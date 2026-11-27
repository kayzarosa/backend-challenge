# Mapa de pastas e arquivos

Guia para se localizar no projeto: o que significa cada pasta, qual o objetivo de cada arquivo e em que ordem ler. As decisões e o "por quê" estão em [ARCHITECTURE.md](../ARCHITECTURE.md).

## A ideia central: três camadas

Cada contexto do sistema (`wallets`, `wagering`, `messaging`, `shared`) é dividido em até três camadas. A regra é que **a seta só aponta para dentro**:

```
infrastructure  ──usa──>  application  ──usa──>  domain
(Nest, banco, SQS)        (casos de uso)          (regras puras)
```

| Camada | O que vive aqui | Pode importar | Por que existe |
|---|---|---|---|
| `domain` | Classes puras: `Money`, `Wallet`, `WagerTransaction`, ledger, eventos | só outras coisas do domínio | As regras de dinheiro não dependem de Nest, ORM nem banco. Dá para testar sem subir nada |
| `application` | Casos de uso (o "o que o sistema faz") e **portas** (interfaces) | `domain` | Orquestra as regras. Fala com o banco **só por interfaces**, então não sabe que existe PostgreSQL |
| `infrastructure` | MikroORM, SQS, controllers HTTP, logger | `application` e `domain` | Os detalhes que podem mudar. Implementa as portas |

**Porta e adaptador:** a porta é uma interface no `application` (ex.: `WageringStore`), e o adaptador é a classe no `infrastructure` que a implementa (ex.: `MikroWageringStore`). Se amanhã trocarem o banco, só o adaptador muda.

## Os contextos (pastas dentro de `src/`)

| Pasta | O que é | Responsabilidade |
|---|---|---|
| `wallets/` | Carteira do jogador | Criar wallet, saldo, débito/crédito, extrato, reconciliação |
| `wagering/` | Transações de aposta | Receber BET/WIN/LOSS/REFUND/ROLLBACK, idempotência, referências fora de ordem, o ledger |
| `messaging/` | Filas e eventos | Consumir o SQS (inbox), publicar eventos (outbox), DLQ |
| `shared/` | Peças usadas por todos | `Money`, erros base, logger, métricas, tratamento de erros HTTP |
| `health/` | Saúde do serviço | `/health/live` e `/health/ready` |
| `auth/` | Autenticação (ponto de extensão) | Guard global que hoje deixa passar tudo, mas já aceita um provedor de identidade |
| `migrations/` | Histórico do banco | Cada arquivo cria ou altera tabelas, com `up` e `down` |
| `test/` | Ajudas dos testes | Banco de teste, dados de exemplo, subir processos reais |
| `e2e/` | Testes de ponta a ponta | 3 processos do sistema operacional, `kill -9`, SIGTERM, queda do banco |
| `load/` | Teste de carga | `bun run test:load`: cenários, métricas, verificação de invariantes |

## Arquivos da raiz

| Arquivo | Para que serve |
|---|---|
| `package.json` | Dependências e scripts (`bun run dev`, `db:up`, `migration:up`, `test`...) |
| `bun.lock` | Versões exatas instaladas (gerado pelo Bun, não editar) |
| `tsconfig.json` | Regras do TypeScript (modo estrito, decorators ligados) |
| `biome.json` | Regras de lint e formatação (2 espaços, aspas duplas, 80 colunas) |
| `docker-compose.yml` | Sobe PostgreSQL (porta 5434) e LocalStack/SQS (porta 4566) |
| `.env.example` | Lista das variáveis de ambiente com os valores padrão |
| `.gitignore` | O que o git ignora (`node_modules`, `.env`, `.DS_Store`...) |
| `README.md` | Como rodar, comandos, API e status HTTP |
| `docs/LOAD-TEST.md` | Relatório do teste de carga: ambiente, metodologia, resultados e análise |
| `docs/load-test-results-baseline.json` | Dados brutos das 3 execuções do teste de carga **antes** da otimização da outbox |
| `docs/load-test-results-outbox-ab.json` | Dados brutos do A/B do publisher da outbox (antigo contra em lote) |
| `ARCHITECTURE.md` | Decisões, trade-offs, limitações e interpretações |
| `CLAUDE.md` | Arquivo gerado pelo `bun init` com orientações do Bun. Não faz parte do produto |

## `src/` arquivo por arquivo

### Entrada da aplicação

| Arquivo | Objetivo |
|---|---|
| `main.ts` | Sobe o Nest, liga o logger JSON, habilita o shutdown gracioso e escuta a porta |
| `app.module.ts` | Módulo raiz: junta banco, módulos de negócio, saúde, autenticação e mensageria. `forRoot` aceita opções (usado nos testes) |
| `mikro-orm.config.ts` | Configuração do MikroORM: quais tabelas existem, conexão, tamanho do pool, onde ficam as migrations |

### `shared/domain` (regras puras compartilhadas)

| Arquivo | Objetivo |
|---|---|
| `money.ts` | A classe `Money`: dinheiro como `Decimal`, imutável, 2 casas, recusa entrada inválida e moedas diferentes. É a peça mais importante do domínio |
| `domain-error.ts` | Base de todos os erros de negócio (cada um tem um `code` estável) |

### `shared/application` (portas e utilitários sem framework)

| Arquivo | Objetivo |
|---|---|
| `ports.ts` | Interfaces `Clock` e `IdGenerator`, para os testes controlarem tempo e ids |
| `metrics.ts` | Interface `Metrics` (o que o sistema mede) e uma versão que não faz nada |
| `logger.ts` | Interface `AppLogger` e quais campos de diagnóstico existem |
| `polling-worker.ts` | Laço genérico "faz um ciclo, dorme se não houve trabalho, para limpo no `stop()`". Serve ao publisher da outbox e ao worker de pendências |

### `shared/infrastructure` (implementações concretas)

| Arquivo | Objetivo |
|---|---|
| `shared.module.ts` | Módulo global: fornece relógio, gerador de id, logger, métricas e a unidade de trabalho do banco |
| `tokens.ts` | "Etiquetas" usadas pelo Nest para injetar dependências (`CLOCK`, `METRICS`...) |
| `json-logger.ts` | Logger que escreve uma linha JSON por evento e **descarta valores monetários** |
| `prom-metrics.ts` | Implementa as métricas no formato Prometheus |
| `metrics.controller.ts` | Expõe `GET /metrics` |
| `http-error.ts` | Traduz qualquer erro do sistema para o status HTTP e o corpo `{code, message, retryable}` |
| `http-error.filter.ts` | Filtro do Nest que usa o `http-error.ts` em todas as rotas |
| `transient-errors.ts` | Decide se um erro é transitório (banco caiu, deadlock) e se é conflito de lock |

### `wallets/`

| Arquivo | Objetivo |
|---|---|
| `domain/wallet.ts` | A carteira. `debit` e `credit` mexem no saldo **e** devolvem o lançamento do ledger, então saldo e ledger nunca divergem. Sobe a `version` só quando o saldo muda |
| `domain/errors.ts` | `InsufficientFundsError`, `InvalidOperationAmountError` |
| `application/create-wallet.ts` | Caso de uso de criar wallet. Com saldo inicial maior que zero, grava a transação `OPENING` e o primeiro lançamento na mesma transação |
| `application/reconcile-wallet.ts` | Compara saldo guardado com saldo reconstruído pelo ledger. Divergência é sinalizada, nunca corrigida |
| `application/errors.ts` | `WalletAlreadyExistsError`, `ResourceNotFoundError` |
| `infrastructure/wallet.schema.ts` | Descreve a tabela `wallets` para o MikroORM |
| `infrastructure/wallet-queries.ts` | Consultas de leitura: wallet e extrato com cursor |
| `infrastructure/postgres-reconciliation-reader.ts` | A consulta SQL única da reconciliação (um snapshot só) |
| `wallets.controller.ts` | Rotas HTTP de `/wallets` |
| `wallets.module.ts` | Monta as peças do contexto e liga as dependências |

### `wagering/` (o coração do negócio)

| Arquivo | Objetivo |
|---|---|
| `domain/wager-transaction.ts` | A transação: estados e transições, regras de referência, direção do ledger. Terminal não muda mais de estado |
| `domain/wager-transaction-kind.ts` | Enum `BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`, `OPENING` |
| `domain/wager-transaction-status.ts` | Enum `PENDING`, `PENDING_REFERENCE`, `PROCESSED`, `REJECTED`, `FAILED` |
| `domain/failure-code.ts` | Códigos estáveis de rejeição (`INSUFFICIENT_FUNDS`, `ALREADY_REVERSED`...) |
| `domain/wallet-ledger-entry.ts` | Lançamento do extrato. **Imutável**: só tem `create` (que confere a conta) e `rehydrate` |
| `domain/ledger-direction.ts` | Enum `DEBIT` / `CREDIT` |
| `domain/events.ts` | Os 4 eventos de integração e o formato do payload |
| `application/submit-wager-transaction.ts` | **O caso de uso central.** Idempotência, lock da wallet, processar, gravar tudo na mesma transação. Serve HTTP e SQS |
| `application/transaction-processor.ts` | As regras de cada tipo (BET, WIN, LOSS, REFUND, ROLLBACK): decide processar, rejeitar ou esperar a referência |
| `application/reprocess-pending-references.ts` | Reprocessa REFUND/ROLLBACK que chegaram antes da referência |
| `application/reference-retry-policy.ts` | Quantas tentativas e quanto esperar entre elas |
| `application/payload-hash.ts` | Calcula o hash (SHA-256 de JSON canônico) que detecta "mesma key, payload diferente" |
| `application/wagering-store.ts` | **Porta**: tudo o que o caso de uso precisa do banco (travar wallet, gravar, ler) |
| `application/errors.ts` | Conflito de idempotência, wallet não encontrada, duplicata, inbox divergente |
| `infrastructure/mikro-wagering-store.ts` | **Adaptador** da porta acima, com MikroORM e SQL. Aqui acontece o `FOR UPDATE` |
| `infrastructure/wager-transaction.schema.ts` | Descreve a tabela `wager_transactions` |
| `infrastructure/wallet-ledger-entry.schema.ts` | Descreve a tabela `wallet_ledger_entries` |
| `infrastructure/transaction-queries.ts` | Consultas de leitura das transações |
| `wagering.controller.ts` | Rotas HTTP: submeter transação e consultas |
| `wagering.module.ts` | Monta as peças e liga as dependências |

### `messaging/`

| Arquivo | Objetivo |
|---|---|
| `domain/integration-event.ts` | Classe base dos eventos (envelope com `eventId`, `correlationId`, `version`...) |
| `domain/inbox-message.ts` | Mensagem recebida do SQS: `receive`, `markProcessed`, `matchesPayload`. Guarda o que já foi visto, para não processar duas vezes |
| `domain/outbox-message.ts` | Mensagem da outbox: pendente, vencida, publicada, backoff dos retries |
| `application/outbox-publisher.ts` | Pega até 100 eventos pendentes, publica em lote e marca como publicado com um `UPDATE` só. Preserva a ordem por wallet |
| `application/wager-message-handler.ts` | Lê uma mensagem do SQS e decide: confirmar, tentar de novo ou mandar para a DLQ |
| `infrastructure/sqs.ts` | Cliente SQS e criação das filas (com DLQ e política de redrive) |
| `infrastructure/sqs-consumer.ts` | Laço que recebe mensagens, aplica o handler, confirma só depois do commit e encerra com graça |
| `infrastructure/sqs-event-publisher.ts` | Envia os eventos da outbox com `SendMessageBatch` (10 por chamada, chamadas em paralelo) e devolve quais foram aceitos |
| `infrastructure/postgres-outbox-store.ts` | Busca lotes da outbox com `FOR UPDATE SKIP LOCKED` |
| `infrastructure/inbox-message.schema.ts` | Descreve a tabela `inbox_messages` |
| `infrastructure/outbox-message.schema.ts` | Descreve a tabela `outbox_messages` |
| `messaging.module.ts` | Liga o consumidor, o publisher e o worker de pendências ao ciclo de vida do Nest |

### `health/` e `auth/`

| Arquivo | Objetivo |
|---|---|
| `health/health.ts` | Lógica da prontidão: roda as checagens com timeout e vira "não pronto" durante o shutdown |
| `health/health.controller.ts` | `GET /health/live` e `GET /health/ready` |
| `health/health.module.ts` | Define quais checagens existem (Postgres, e SQS quando a mensageria está ligada) |
| `auth/provider-identity.port.ts` | **O ponto de extensão:** interface "quem é este provedor?" |
| `auth/noop-provider-identity.ts` | Implementação atual: aceita todo mundo |
| `auth/auth.guard.ts` | Guard global que consulta a porta e responde 401 se ela recusar |
| `auth/public.decorator.ts` | Marca rotas abertas (`/health`, `/metrics`) |
| `auth/auth.module.ts` | Registra o guard para a aplicação inteira |

### `migrations/`

| Arquivo | O que faz |
|---|---|
| `Migration...224247.ts` | Cria a tabela `wallets` com `CHECK (balance >= 0)` |
| `Migration...225620.ts` | Cria `wager_transactions`, `wallet_ledger_entries`, `inbox_messages` e `outbox_messages`, com todas as constraints, chaves estrangeiras, índices parciais e o trigger que torna o ledger imutável |
| `Migration...230500.ts` | Adiciona `observed_balance` (saldo da época, usado no replay) e troca o índice para "uma reversão por referência" |
| `Migration...231500.ts` | Adiciona as colunas de tentativas das referências pendentes |

## Testes

| Arquivo | O que prova |
|---|---|
| `shared/domain/money.test.ts` | Escala, entradas inválidas, aritmética exata, moedas diferentes, imutabilidade |
| `wallets/domain/wallet.test.ts` | Débito, crédito, saldo insuficiente, versão, saldo final igual ao ledger |
| `wagering/domain/wager-transaction.test.ts` | Estados, transições, regras de referência, direção do ledger |
| `messaging/domain/outbox-message.test.ts` | Backoff, estados da outbox, envelope do evento |
| `messaging/domain/inbox-message.test.ts` | Estados da inbox e erro ao processar duas vezes |
| `wagering/application/payload-hash.test.ts` | O hash muda com qualquer campo de negócio e ignora metadados de transporte |
| `shared/infrastructure/*.test.ts` | Mapa de erros HTTP e o logger (que não vaza valores) |
| `wagering/application/submit-wager-transaction.integration.test.ts` | **O cenário obrigatório** e a idempotência, com PostgreSQL real |
| `wagering/application/reprocess-pending-references.integration.test.ts` | Referências fora de ordem, backoff, limite de tentativas |
| `messaging/outbox-publisher.integration.test.ts` | Dois publishers, ordem por wallet, retry, crash antes do commit |
| `messaging/wager-consumer.integration.test.ts` | Inbox, redelivery, DLQ, retry, 3 consumidores, SIGTERM (SQS real) |
| `schema.integration.test.ts` | **Cada constraint do banco** tentando ser violada, migrations revertidas por inteiro, e atomicidade com falha injetada em cada etapa |
| `http-api.integration.test.ts` | A API inteira e o mapa de status HTTP |
| `observability.integration.test.ts` | Métricas, logs, health e reconciliação sob escrita concorrente |
| `auth/auth.integration.test.ts` | O ponto de extensão de autenticação funcionando |
| `e2e/multi-process.e2e.test.ts` | **3 processos reais**, `kill -9` e SIGTERM |
| `e2e/postgres-outage.e2e.test.ts` | O banco cai e volta enquanto a aplicação roda: 503 retryable, o processo sobrevive, nada duplica |
| `load/load-test.ts` | O experimento de carga: sobe 3 processos, aplica carga (wallets distribuídas, wallet quente, SQS), mede latência, espera pelo lock e lag da outbox, e confere saldo × ledger no fim |
| `test/tcp-proxy.ts` | Proxy TCP que corta e restaura a conexão com o banco (simula a queda sem mexer no Docker) |
| `test/test-database.ts` | Cria o banco `wagering_test` e aplica as migrations |
| `test/seed.ts` | Cria wallets de teste e funções de conferência (saldo versus ledger) |
| `test/cluster.ts` | Sobe e mata processos da aplicação e cria filas de teste |

## Como uma requisição percorre o código

`POST /wagering/transactions`, de ponta a ponta:

1. `wagering.controller.ts` valida o corpo (Zod) e o header `Idempotency-Key`.
2. `submit-wager-transaction.ts` monta a `WagerTransaction` (`domain/wager-transaction.ts`) e calcula o hash do payload.
3. Abre uma transação SQL e **trava a wallet** (`mikro-wagering-store.ts`, `lockWallet`).
4. Relê a idempotência. Se já existe, devolve o resultado original (replay).
5. `transaction-processor.ts` aplica a regra do tipo. `wallet.ts` debita ou credita e devolve o lançamento.
6. Grava a transação, o lançamento, o saldo novo e os eventos na outbox, tudo na mesma transação.
7. `http-error.ts` traduz qualquer erro; o controller escolhe o status (201, 200, 202 ou 422).
8. Depois, `outbox-publisher.ts` publica os eventos no SQS.

Pelo SQS o caminho é o mesmo, só muda a porta de entrada: `sqs-consumer.ts` → `wager-message-handler.ts` → o mesmo `submit-wager-transaction.ts`, com a inbox gravada na mesma transação.

## Em que ordem ler (para a apresentação)

1. `shared/domain/money.ts`: dinheiro exato, a base de tudo.
2. `wallets/domain/wallet.ts` e `wagering/domain/wallet-ledger-entry.ts`: saldo e ledger nascem juntos.
3. `wagering/domain/wager-transaction.ts`: estados e regras de referência.
4. `migrations/Migration...225620.ts`: as garantias que o **banco** impõe.
5. `wagering/application/submit-wager-transaction.ts`: o caso de uso central.
6. `wagering/infrastructure/mikro-wagering-store.ts`: o lock e as escritas.
7. `messaging/`: inbox, outbox e consumidor.
8. `e2e/multi-process.e2e.test.ts`: a prova de que funciona com vários processos e com crashes.
