# Arquitetura e decisões

Este documento explica **por que** o sistema é como é: as garantias que ele oferece, onde cada uma é aplicada, o que foi interpretado além do enunciado e o que ficou de fora. Setup e comandos estão no [README.md](README.md).

## Visão geral

```
 Provedores                                                   Consumidores dos eventos
     |                                                                  ^
     | HTTP (Idempotency-Key)            SQS FIFO                       | SQS FIFO
     v                                       |                          |
+--------------+                    +----------------+          +----------------+
| Controllers  |                    | SqsConsumer    |          | OutboxPublisher|
| (Nest + Zod) |                    | + inbox        |          | (SKIP LOCKED)  |
+------+-------+                    +-------+--------+          +--------^-------+
       |                                    |                            |
       +----------------+-------------------+                            |
                        v                                                |
           +-------------------------------+                             |
           | SubmitWagerTransactionUseCase |   mesma transação SQL       |
           |  1. trava a wallet (FOR UPDATE)|                            |
           |  2. relê a idempotência        |                            |
           |  3. aplica a regra de negócio  |                            |
           |  4. wallet + ledger + inbox ---+--> PostgreSQL --------------+
           |  5. outbox (eventos)           |     (constraints, trigger,
           +-------------------------------+      índices parciais)
```

Três processos em segundo plano compartilham o mesmo banco e podem rodar em qualquer número de instâncias: o consumidor SQS, o publisher da outbox e o worker de referências pendentes.

**Camadas por contexto** (`wallets`, `wagering`, `messaging`, `shared`): `domain` (classes puras, sem Nest nem ORM), `application` (casos de uso e portas) e `infrastructure` (MikroORM, SQS, HTTP). O domínio nunca importa infraestrutura, e os casos de uso falam com o banco só por portas (`WageringStore`, `OutboxStore`, `ReconciliationReader`).

## Garantias e onde são aplicadas

O desafio exige que unicidade, imutabilidade e não-negatividade valham **no schema**, e não só no código. O código tenta evitar a violação; o banco é a última linha de defesa.

| Garantia | No código | No banco |
|---|---|---|
| Saldo nunca negativo | `Wallet.debit` recusa saldo insuficiente | `CHECK (balance >= 0)` em `wallets` e `CHECK (balance_after >= 0)` no ledger |
| Uma wallet por jogador e moeda | `WalletAlreadyExistsError` | `UNIQUE (player_id, currency)` |
| Idempotência persistente | caso de uso relê dentro do lock | `UNIQUE (idempotency_key)` e `UNIQUE (provider_id, external_transaction_id)` |
| Ledger imutável | `WalletLedgerEntry` não tem métodos de mutação | trigger `BEFORE UPDATE OR DELETE` levanta exceção |
| Lançamento coerente | `WalletLedgerEntry.create` valida `antes ± valor = depois` | `CHECK` com a mesma aritmética por direção, e `amount > 0` |
| No máximo um lançamento por transação e wallet | uma transação gera no máximo um lançamento | `UNIQUE (wallet_id, transaction_id)` |
| Cada referência é revertida uma vez | `AlreadyReversed` no processador | índice único parcial em `reference_transaction_id` (`PROCESSED` com `REFUND`/`ROLLBACK`) |
| Valores de `kind`, `status` e `direction` válidos | enums | `CHECK ... IN (...)` |
| Rejeitada ou falha carrega `failure_code` | `reject(code)` / `fail(code)` | `CHECK` que liga o status ao `failure_code` |
| Integridade referencial | | chaves estrangeiras de `wager_transactions` e do ledger |
| Deduplicação de mensagens | | chave primária `(consumer_name, message_id)` na inbox |

O trigger bloqueia `UPDATE` e `DELETE`, mas **não** `TRUNCATE`: deixei assim de propósito para os testes limparem as tabelas. Em produção o caminho é revogar `TRUNCATE` e a escrita direta do papel da aplicação.

## Dinheiro

- Nenhum `number`, `float` ou `double` toca em dinheiro. `Money` embrulha `Decimal` (`decimal.js`), é imutável e sempre serializa com escala fixa de 2 casas (`toFixed(2)`).
- Entrada aceita só `^\d+(\.\d{1,2})?$`: `"25"` e `"25.5"` viram `"25.00"` e `"25.50"`. Recusa vazio, `NaN`, `Infinity`, notação científica, mais de 2 casas e negativos. A moeda precisa ter 3 letras maiúsculas.
- Negativo só existe como **resultado** de conta (`subtract`, `negate`), nunca como entrada. É por isso que o construtor é privado.
- Operações entre moedas diferentes lançam `CurrencyMismatchError`. O modelo é multi-moeda; os testes cobrem o conflito de moeda.
- Persistência: colunas `numeric(19,2)` separadas de `currency`. No MikroORM o decimal chega como **string**, e um mapper reidrata em `Money`. O domínio não depende de nenhum tipo do ORM.

## Escolha do ORM e estratégia transacional

MikroORM, por três motivos: `EntityManager.transactional()` com fork por unidade de trabalho, `LockMode.PESSIMISTIC_WRITE` nativo, e `EntitySchema`, que permite descrever a tabela **sem decorators** nas classes de domínio.

- **Mapeamento sem decorators.** As classes de domínio (`Wallet`, `WagerTransaction`...) têm construtor privado e factories (`create`, `rehydrate`). As tabelas são descritas por `EntitySchema` em `infrastructure/*.schema.ts`, com interfaces `Row` simples, e mappers convertem as duas pontas. Isso também contorna uma limitação do Bun: ele não emite decorator metadata, então todo construtor do Nest usa `@Inject(...)` explícito ou `useFactory`.
- **Unit of Work usado de forma enxuta.** Cada caso de uso roda em `em.fork().transactional(...)`. Para linhas append-only (ledger, outbox, transação) o código usa `em.insert`, que emite o `INSERT` na hora, e `em.nativeUpdate` para a wallet. O Identity Map não ajuda numa wallet que é lida e escrita sob lock, e o `INSERT` imediato deixa a ordem das escritas explícita e previsível.
- **SQL cru dentro da transação com `em.execute`.** `em.getConnection().execute` roda **fora** da transação (outra conexão, autocommit); um teste de concorrência expôs isso. Tudo que precisa participar da transação usa `em.execute`.
- **Migrations versionadas e reversíveis**, escritas à mão (`up` e `down`). O `migration:create` do MikroORM não conhece `CHECK`, trigger nem índice parcial e tenta apagá-los, então a geração automática ficou desligada (`snapshot: false`).

## Concorrência

A unidade de concorrência é a `walletId`. **Estratégia: lock pessimista por linha** (`SELECT ... FOR UPDATE` na wallet), dentro da transação do caso de uso, em `READ COMMITTED`.

Por que pessimista e não otimista com retry:

- Wallets quentes (muitas apostas na mesma wallet) fariam o otimista colidir em cascata e gastar CPU e conexões em retries. Com o lock, as operações da mesma wallet **enfileiram no banco** e nunca perdem trabalho.
- É correto com qualquer número de instâncias, porque o lock vive no PostgreSQL, e não na memória do processo.
- Wallets diferentes não se bloqueiam: o lock é por linha, não existe lock global.

Detalhes que importam:

- **Ordem de lock fixa: wallet primeiro, depois a linha da transação** (worker de referências pendentes). O fluxo de submissão usa a mesma ordem, então não há ciclo.
- A `version` da wallet **só sobe quando o saldo muda** (`debit`/`credit`). Com o lock pessimista ela não é usada para detectar conflito; serve a quem consome os eventos (`walletVersion`) para ordenar mudanças.
- Cada `UPDATE` de saldo parte do valor lido **depois** de obter o lock, então não existe `read → calculate → update` sem controle de concorrência.
- Deadlock e timeout de lock são contados (`wager_lock_conflicts_total`) e viram 503 retryable.

Cenário obrigatório (saldo 100.00, duas apostas de 80.00 ao mesmo tempo): exatamente uma `PROCESSED`, a outra `REJECTED` com `INSUFFICIENT_FUNDS`, saldo final 20.00, um lançamento de débito. Está coberto por teste de integração, por HTTP, por SQS e com processos reais.

## Idempotência

- O header `Idempotency-Key` é obrigatório e é a fonte da verdade. O padrão recomendado é `{providerId}:{externalTransactionId}`.
- **`payloadHash`**: SHA-256 de um JSON canônico (chaves em ordem alfabética) dos campos de negócio `externalTransactionId`, `gameId`, `kind`, `money` (`amount` normalizado a 2 casas e `currency`), `playerId`, `providerId`, `roundId`, `walletId` e `referenceExternalTransactionId` (só quando presente). O header e os metadados de transporte (`correlationId`) **não** entram. Como o valor é normalizado, `"25"` e `"25.00"` geram o mesmo hash.
- **Mesma key com payload diferente é conflito** (409), e não replay.
- Fluxo em três camadas, porque uma verificação sozinha não basta:
  1. Leitura rápida, sem lock, só para responder replays sem esperar.
  2. Releitura **dentro do lock da wallet**. Requisições idênticas na mesma wallet são serializadas pelo lock e a segunda enxerga a primeira já confirmada.
  3. Os `UNIQUE` do banco, como rede de segurança. Requisições com a mesma key em **wallets diferentes** não compartilham lock e podem correr; a segunda recebe violação de unicidade, relê, vê o payload diferente e responde conflito.
- **Replay devolve o resultado original**, inclusive o saldo observado naquele momento: a coluna `observed_balance` guarda o saldo no instante do processamento. Replay de uma rejeição devolve a mesma rejeição.
- Reutilizar o `externalTransactionId` com outra key de idempotência também é conflito.
- Nada de cache em memória na idempotência: tudo é consultado no banco.

## Inbox e Outbox

**Inbox** (`inbox_messages`, chave `(consumer_name, message_id)`, modelada pela classe `InboxMessage` com `receive`, `rehydrate`, `isProcessed` e `markProcessed`): o registro da mensagem, a mudança financeira, o ledger e a outbox acontecem **na mesma transação** (o caso de uso HTTP recebe um parâmetro opcional `inbox`, então o código é o mesmo nos dois canais). Se algo falhar, a inbox também é desfeita. O mesmo `messageId` com payload diferente é erro permanente.

**Outbox** (`outbox_messages`): os eventos são linhas gravadas na mesma transação financeira, então **nenhum evento sai antes do commit**, e nenhum evento confirmado se perde.

O publisher funciona com vários processos concorrentes:

- Reivindica lotes com `FOR UPDATE SKIP LOCKED` (duas instâncias nunca pegam a mesma linha) e repete `published_at is null` na consulta externa, porque o `FOR UPDATE` só revalida colunas da tabela principal, e sem isso uma linha publicada por outra instância poderia voltar.
- **Só o primeiro pendente de cada wallet é reivindicado por rodada**, e só se já estiver no horário. Isso preserva a ordem por wallet: um evento que falhou e está em backoff impede que os seguintes da mesma wallet o ultrapassem, inclusive entre publishers diferentes.
- Publica no SQS e **só então** marca como publicado. Se o processo morrer entre o envio e o commit, outra instância republica. A fila FIFO descarta o duplicado dentro da janela de 5 minutos (`MessageDeduplicationId = eventId`), e quem consome deve deduplicar por `eventId`, porque a entrega é *at-least-once*.
- Falha de envio: `attempts + 1` e backoff exponencial (1s, 2s, 4s... teto de 5 minutos).

Eventos (`data` carrega `MoneyProps`, nunca a instância de `Money`):

| Evento | Quando |
|---|---|
| `WagerTransactionProcessed` | qualquer transação aplicada, inclusive LOSS |
| `WagerTransactionRejected` | rejeição por regra de negócio (inclusive `REFERENCE_NOT_FOUND`) |
| `WalletBalanceChanged` | somente quando o saldo muda |
| `WagerTransactionPendingReference` | referência ausente, **uma única vez** |

## Consumidor SQS

- **Ack só depois do commit.** Se o processo morrer entre o commit e o ack, a mensagem volta, a inbox reconhece e o efeito não se repete.
- Classificação de erros:

| Tipo | Exemplos | O que acontece |
|---|---|---|
| Resultado de negócio (terminal) | processada, rejeitada, `PENDING_REFERENCE` | ack |
| Permanente | JSON quebrado, campo faltando, tipo desconhecido, `OPENING`, valor inválido, wallet inexistente, conflito de idempotência, inbox com payload diferente | vai direto para a DLQ, com o motivo num atributo (`failureReason`) |
| Transitório | banco fora, deadlock, erro inesperado | retry com backoff exponencial via `ChangeMessageVisibility` (2s, 4s, 8s... teto de 300s) |

- **Limite de tentativas: 5.** Esgotado, a mensagem vai para a DLQ com `MAX_ATTEMPTS_EXCEEDED`. A fila também tem `RedrivePolicy` com `maxReceiveCount = 5`, como rede de segurança para o caso de o processo morrer em loop sem nunca executar o tratamento.
- **Não confiamos só no FIFO.** O `MessageGroupId = walletId` ajuda na ordem, mas a consistência vem do lock e da inbox. Mensagens de grupos diferentes de um mesmo lote são processadas em paralelo; as do mesmo grupo, em sequência.
- **SIGTERM:** o consumidor para de receber, deixa terminar o que já começou, devolve à fila (visibilidade 0) o que ainda não começou, e `/health/ready` passa a responder 503 para o balanceador drenar. Teste com processos reais comprova que nada se perde nem duplica.

## Referências fora de ordem

`REFUND` e `ROLLBACK` exigem `referenceExternalTransactionId`, resolvido por `(providerId, referenceExternalTransactionId)`. A referência precisa ser do mesmo provider, jogador, wallet, moeda e rodada, estar `PROCESSED` e ter o mesmo valor. `REFUND` só referencia `BET`; `ROLLBACK` referencia `BET`, `WIN` ou `REFUND`.

Se a referência ainda não existe, a transação é gravada como `PENDING_REFERENCE` (HTTP 202) e um worker agendado a reprocessa sob lock:

- **Backoff exponencial:** 5s, 10s, 20s... com teto de 300s.
- **Limite: 10 tentativas, cerca de 20 minutos** (a tentativa imediata mais esperas de 5+10+20+40+80+160+300+300+300 segundos). Justificativa: provedores *at-least-once* costumam reentregar em segundos ou minutos; passado isso é improvável que a referência apareça, e deixar a transação pendente para sempre esconde o problema. Tudo é configurável por variável de ambiente.
- Esgotado o limite: `REJECTED` com `REFERENCE_NOT_FOUND` e publicação de `WagerTransactionRejected`.
- A referência pode existir mas ainda estar pendente (cadeia `REFUND` → `ROLLBACK` do `REFUND`): a transação continua pendente.
- Múltiplos workers são seguros: cada candidato é reprocessado sob o lock da wallet, relido com `FOR UPDATE` e ignorado se outro worker já o resolveu.

## Modelo de domínio e estados

Todas as classes têm construtor privado e factories estáticas; `rehydrate` reconstrói estado já persistido sem revalidar transições.

Transições de `WagerTransaction` (as demais lançam `InvalidTransactionStateError`, que é erro de programação, e não caminho de negócio):

| De | Para |
|---|---|
| `PENDING` | `PROCESSED`, `PENDING_REFERENCE`, `REJECTED`, `FAILED` |
| `PENDING_REFERENCE` | `PROCESSED`, `REJECTED`, `FAILED` (e permanece em `PENDING_REFERENCE` a cada nova tentativa sem referência) |
| `PROCESSED`, `REJECTED`, `FAILED` | nenhuma (terminais) |

Dois detalhes honestos sobre o uso real:

- A transação nasce `PENDING` **em memória**, é processada, e só então é gravada uma vez com o estado final. Por isso nenhuma linha fica `PENDING` no banco.
- `FAILED` está modelado e protegido, mas nenhum fluxo atual o produz: erros permanentes de infraestrutura vão para a DLQ, e os transitórios viram retry.

`OPENING` é interno: só pode ser criado por `WagerTransaction.createOpening`, e `create` o recusa, então nem a API nem a fila conseguem submetê-lo.

## Taxonomia de falhas

Toda rejeição carrega um `failureCode` estável. A coluna "Reenviar?" diz ao provedor o que fazer.

| `failureCode` | Quando acontece | Reenviar? |
|---|---|---|
| `INSUFFICIENT_FUNDS` | `BET` sem saldo | Não. O saldo precisa mudar antes; uma nova tentativa é uma **nova** transação |
| `REVERSAL_WOULD_GO_NEGATIVE` | `REFUND`/`ROLLBACK` que deixaria o saldo negativo (o jogador já gastou o valor) | Não. É uma situação operacional distinta e fica auditável |
| `REFERENCE_NOT_FOUND` | referência não apareceu até o limite de tentativas | Só depois de corrigir ou enviar a referência |
| `REFERENCE_NOT_PROCESSED` | a referência existe, mas foi rejeitada | Não |
| `REFERENCE_MISMATCH` | outro provider, jogador, wallet ou rodada | Corrigir o payload |
| `INVALID_REFERENCE_KIND` | `REFUND` de algo que não é `BET`, ou `ROLLBACK` de `LOSS`/`ROLLBACK` | Corrigir o payload |
| `AMOUNT_MISMATCH` | valor diferente da referência (reversão parcial está fora do escopo) | Corrigir o payload |
| `ALREADY_REVERSED` | a referência já foi revertida | Não |
| `CURRENCY_MISMATCH` | moeda da operação diferente da wallet ou da referência | Corrigir o payload |
| `PLAYER_WALLET_MISMATCH` | o jogador não é o dono da wallet | Corrigir o payload |
| `INTERNAL_ERROR` | reservado para `FAILED` | Reenviar com cautela |

`WALLET_NOT_FOUND` **não** é persistido como rejeição, porque a transação precisa de uma wallet existente (chave estrangeira). Vira 404 na API e DLQ na fila.

## Reconciliação

`POST /wallets/:id/reconciliation` calcula o saldo reconstruído (créditos menos débitos do ledger) e compara com o saldo guardado, **em uma única consulta SQL**. Duas consultas separadas poderiam enxergar estados diferentes quando uma escrita concorrente acontece entre elas e gerar falso alarme; um teste roda 40 reconciliações durante 60 apostas concorrentes e nunca vê divergência.

Créditos e débitos são somados separadamente porque um ledger corrompido poderia dar soma negativa, e o `Money.from` recusa negativo. Divergência **não é corrigida**: é logada (nível `error`), contada em `wager_reconciliation_divergences_total` e sinalizada na resposta (`consistent: false`, com `difference`).

## Observabilidade

- **Logs JSON** com `correlationId`, `messageId`, `transactionId`, `walletId` e `providerId`. Campos financeiros (`amount`, `money`, `balance`, `payload`, `body`) são descartados **pelo próprio logger**, então nenhum payload financeiro vaza mesmo se alguém passar sem querer.
- **Métricas** em `GET /metrics` (um registry por processo):

| Métrica | O que mede |
|---|---|
| `wager_transactions_total{kind,status}` | transações por tipo e status |
| `wager_duplicates_detected_total{source}` | duplicatas por idempotência e por inbox |
| `wager_retries_total{component,reason}` | retries do consumidor, da outbox e das pendências |
| `wager_dlq_messages_total{reason}` | mensagens enviadas à DLQ |
| `wager_lock_conflicts_total{type}` | deadlocks e corridas de idempotência |
| `wager_wallet_lock_wait_seconds` | tempo esperando o lock da wallet (wallet quente) |
| `wager_processing_duration_seconds{outcome}` | latência de processamento |
| `wager_outbox_pending` e `wager_outbox_lag_seconds` | eventos não publicados e idade do mais antigo |
| `wager_pending_reference_transactions` | transações esperando referência |
| `wager_reconciliation_divergences_total` | divergências encontradas |

- **Health:** `/health/live` só diz que o processo está vivo. `/health/ready` checa PostgreSQL e SQS com timeout de 2s e identifica qual falhou. Durante o shutdown ele responde 503.

## Autenticação

**Decisão: não implementada.** O enunciado aceita isso desde que a decisão seja documentada e o ponto de extensão fique explícito, para não competir com correção financeira, concorrência e idempotência.

**Ponto de extensão no código** (`src/auth/`): um `AuthGuard` global que delega a um `ProviderIdentityPort` (`authenticate(authorizationHeader) → ProviderIdentity | undefined`). O padrão é um `NoopProviderIdentity`. `/health/*` e `/metrics` são marcados com `@Public()`. Um teste pluga uma identidade real e prova que sem credencial a resposta é 401 e que health e métricas seguem abertos.

**Desenho que seria adotado:** um Identity Provider externo (Keycloak ou Zitadel, via OIDC), sem tabela própria de usuários nem hash de senha. Cada provedor seria um *client* com `client_credentials`. O `ProviderIdentityPort` validaria o JWT (assinatura via JWKS, `iss`, `aud`, expiração) e devolveria o `providerId` a partir de uma claim. O guard então exigiria que o `providerId` autenticado seja igual ao `providerId` do corpo, para um provedor não operar em nome de outro. Mensagens vindas da fila continuam tratadas como canal interno confiável, mas o `providerId` delas segue sujeito às mesmas validações de domínio.

## Interpretações adicionais

O enunciado pede que toda interpretação seja documentada:

1. **Uma referência só pode ser revertida uma vez, por qualquer reversão** (`REFUND` ou `ROLLBACK`), e não "uma vez por tipo". Isso é mais estrito que o texto: com a regra por tipo, uma `BET` poderia receber um `REFUND` **e** um `ROLLBACK`, e o jogador seria creditado duas vezes, violando "não duplicar créditos". O índice único parcial reflete essa escolha.
2. **`ROLLBACK` não reverte `LOSS`** (não tem lançamento para inverter) nem outro `ROLLBACK`.
3. **`WIN` pode trazer `referenceExternalTransactionId`, mas ele é ignorado.** A regra diz que `WIN` "pode referenciar", sem exigir validação.
4. **`LOSS` aceita valor zero**; as demais operações exigem valor positivo.
5. **O jogador da operação precisa ser o dono da wallet** (`PLAYER_WALLET_MISMATCH`).
6. **Wallet inexistente não é persistido** como rejeição (veja a taxonomia).
7. **Abrir uma wallet com saldo inicial maior que zero** gera `WagerTransactionProcessed` e `WalletBalanceChanged` para o `OPENING`, e a wallet nasce na `version` 1 (o lançamento de abertura não incrementa a versão).
8. **Reutilizar o `externalTransactionId` com outra key de idempotência** é conflito.

## Trade-offs e limitações

- **Wallet quente tem teto de vazão.** O lock pessimista serializa as operações da mesma wallet. É o preço da correção sem retries; `wager_wallet_lock_wait_seconds` mostra quando isso aparece. Wallets diferentes escalam em paralelo.
- **Conexões com o Postgres.** Instâncias × `DB_POOL_MAX` precisa ficar abaixo de `max_connections`. Um teste com 3 processos chegou a esgotar as conexões com o pool antigo (30 por processo), e o sistema respondeu 503 retryable em vez de errar. Em produção, PgBouncer em modo transaction.
- **O publisher segura uma transação aberta durante o envio ao SQS** para manter o lock do lote. O lote é pequeno (20) e há um evento por wallet por rodada. Uma wallet muito quente publica no máximo um evento por ciclo.
- **A ordem na fila de eventos é otimização, não garantia.** Reentrega e a janela de 5 minutos da FIFO podem repetir um evento; consumidores devem deduplicar por `eventId` e usar `walletVersion` para ordenar.
- **Teste de carga:** `bun run test:load`. Os números e a análise (incluindo o que não foi possível explicar) estão em [docs/LOAD-TEST.md](docs/LOAD-TEST.md).
- **A outbox publica em lote** (`SendMessageBatch`, 10 por chamada, 4 em paralelo, lote de 100). Medido em A/B contra a versão de um `SendMessage` por evento: o lag sob carga sustentada em wallets distribuídas caiu de ~9,8 s para ~1,2 s. **Numa wallet quente o lag continua em ~8 s**, porque a regra de ordem por wallet só deixa publicar 1 evento por wallet a cada ciclo; remover esse limite exigiria enviar eventos consecutivos da mesma wallet na mesma chamada e tratar falha parcial no meio de um grupo, e não foi feito.
- **Uma wallet quente fica em ~245 transações por segundo** (o lock é segurado por ~4 ms), qualquer que seja a concorrência.
- **LocalStack não é o SQS real.** Comportamentos como redrive, janela de deduplicação e atrasos de contagem de atributos podem variar; os testes aguardam as filas esvaziarem em vez de assumir tempo exato.
- **SIGTERM:** o Nest encerra os módulos e depois re-emite o sinal, então o código de saída do processo não é 0. O que os testes garantem é o que importa: nada perdido e nada duplicado.
- **`TRUNCATE` do ledger não é bloqueado** (veja Garantias).
- **Gancho de falha para testes:** `FAULT_CRASH_BEFORE_ACK=1` mata o processo entre o commit e o ack. Só liga com a variável, nunca por padrão.
- **`FAILED` e reversão parcial** estão fora do que o sistema produz hoje.
- **Sem reprocessamento automático da DLQ.** Mensagens lá exigem decisão humana e o motivo vem no atributo `failureReason`.
- **Sem tracing distribuído** (OpenTelemetry é opcional). O `correlationId` atravessa HTTP, mensagem e eventos.
- **`/metrics` é público**, como os health checks. Em produção deve ficar numa rede interna.

## O que os testes de concorrência revelaram

Escrever os testes antes de confiar no código encontrou defeitos que revisão de código não pegaria:

1. `em.getConnection().execute` rodava **fora da transação**: o `FOR UPDATE SKIP LOCKED` da outbox soltava o lock na hora e um crash antes do commit não fazia rollback.
2. Depois de uma falha, o evento seguinte da mesma wallet **passava na frente** do que estava em backoff. Corrigido com a regra do primeiro pendente por wallet.
3. O `FOR UPDATE` do Postgres não revalida a subconsulta: uma linha já publicada por outra instância voltava ao lote.
4. A checagem de idempotência fazia duas consultas separadas, e uma requisição concorrente gerava um falso "conflito".
5. O pool de 30 conexões por processo estourou o `max_connections` com 3 instâncias.
6. Com o banco caindo, a API às vezes respondia 500 em vez de 503: o erro `write EPIPE` (escrita numa conexão já derrubada) não estava na lista de falhas transitórias. Só aparecia em parte das execuções, e a lista agora cobre os códigos de rede e as classes `08` e `57P` do Postgres.

## Estrutura dos testes

- **Sem mocks de banco e fila:** PostgreSQL e LocalStack reais. Os testes criam o banco `wagering_test` e filas de nome único por teste.
- **Concorrência de verdade:** `Promise.all` com conexões independentes, e processos do sistema operacional (`bun src/main.ts`) com `kill -9` e SIGTERM.
- **Determinismo:** os testes aguardam condições (`until`) em vez de dormir um tempo fixo, e os de fila e concorrência foram executados várias vezes seguidas.
- **Cada garantia do schema tem teste próprio** que tenta violá-la direto no banco (saldo negativo, unicidades, ledger, reversão duplicada, inbox, outbox), e as migrations são aplicadas, revertidas por inteiro e reaplicadas num banco descartável.
- **Atomicidade provada por falha injetada:** o armazenamento falha em cada etapa (transação, ledger, saldo, outbox, inbox) e o teste confirma que nada do resto foi gravado.
- **Indisponibilidade do PostgreSQL:** um proxy TCP controlável corta e restaura a conexão enquanto a aplicação roda, sem depender do Docker.
- **Invariante final** em todos os cenários de dinheiro: `wallet.balance == saldo reconstruído pelo ledger`.
