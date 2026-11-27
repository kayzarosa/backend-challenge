# Wagering Processor

Serviço financeiro distribuído que processa transações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) vindas de múltiplos provedores, por HTTP e por SQS, mantendo saldo, ledger e eventos consistentes mesmo com mensagens duplicadas, fora de ordem, processos mortos e várias instâncias concorrentes.

As decisões de projeto, os trade-offs e as limitações estão em [ARCHITECTURE.md](ARCHITECTURE.md). O mapa de pastas e arquivos está em [docs/MAPA-DE-PASTAS.md](docs/MAPA-DE-PASTAS.md).

## Stack

| Item | Escolha |
|---|---|
| Runtime, gerenciador de pacotes e test runner | Bun 1.x |
| Linguagem | TypeScript em modo estrito |
| Framework | NestJS |
| ORM | MikroORM 7 (`EntityManager.transactional()`, `LockMode`) |
| Banco | PostgreSQL 17 |
| Mensageria | AWS SQS (FIFO) via LocalStack |
| Dinheiro | `decimal.js` por trás da classe `Money` (string decimal, 2 casas) |
| Métricas / logs | `prom-client` / JSON estruturado |
| Lint e formatação | Biome |

## Pré-requisitos

- [Bun](https://bun.sh) 1.x
- Docker com `docker compose` (Docker Desktop, Colima ou equivalente)

## Subindo o ambiente

```bash
bun install
bun run db:up
bun run migration:up
bun run dev
```

| Comando | O que faz |
|---|---|
| `bun run db:up` | Sobe PostgreSQL (porta **5434**) e LocalStack (porta **4566**) e espera ficarem saudáveis |
| `bun run migration:up` | Aplica as migrations (criam tabelas, constraints, índices parciais e o trigger do ledger) |
| `bun run dev` | Sobe a API em `http://localhost:3000` com reload |
| `bun run start` | Sobe a API sem reload |
| `bun run db:down` | Derruba os containers (`docker compose down -v` também apaga os dados) |

Ao subir, a aplicação cria as filas `wager-transactions.fifo`, `wager-transactions-dlq.fifo` (DLQ) e `wager-events.fifo` (eventos de integração) se elas não existirem.

## Testes

Os testes de integração usam PostgreSQL e LocalStack **reais**. Com `bun run db:up` já executado:

```bash
bun test
```

| Comando | Escopo |
|---|---|
| `bun test` | Tudo: unidade, integração e processos reais |
| `bun run test:integration` | Só os testes de integração (banco e SQS reais) |
| `bun run test:e2e` | Só os testes com processos do sistema operacional: 3 instâncias, `kill -9`, SIGTERM e queda do PostgreSQL |
| `bun run test:load` | Teste de carga (3 processos, ~3 minutos). Veja [docs/LOAD-TEST.md](docs/LOAD-TEST.md) |
| `bun run typecheck` | Verificação de tipos |
| `bun run lint` | Biome (somente verifica, não altera arquivos) |

Os testes criam sozinhos o banco `wagering_test` e aplicam as migrations nele, então o banco de desenvolvimento nunca é tocado. Cada teste de fila usa filas com nome único.

O que está coberto (273 testes):

- **Unidade:** `Money` (escala, entradas inválidas, imutabilidade), invariantes da `Wallet`, regras de BET, WIN, LOSS, REFUND e ROLLBACK, conflito de moeda, `payloadHash` divergente, `OutboxMessage`, envelope de eventos, logger.
- **Integração (banco e SQS reais):** cada constraint do schema (saldo negativo, unicidades, ledger imutável e coerente, uma reversão por referência, inbox, outbox); migrations aplicadas, revertidas por inteiro e reaplicadas; atomicidade entre wallet, ledger, inbox e outbox (falha simulada em cada etapa desfaz tudo); inbox e redelivery; publishers concorrentes sobre a mesma outbox; retry e DLQ; referências fora de ordem; reconciliação; health; métricas; autenticação plugável.
- **Concorrência:** a mesma aposta 50 vezes em paralelo gera um único débito; duas apostas de 80 com saldo 100; wallets distintas em paralelo; REFUNDs concorrentes da mesma BET.
- **Processos reais (3 processos do SO):** os mesmos cenários espalhados entre processos; `kill -9` depois do commit e antes do ack; `kill -9` no meio da carga; `kill -9` depois do commit e antes de publicar; reinício com referência pendente; SIGTERM.
- **PostgreSQL indisponível:** um proxy TCP corta e restaura a conexão com o banco enquanto a aplicação roda. A API responde 503 retryable, o processo sobrevive, o consumidor SQS tenta de novo, e cada aposta é debitada exatamente uma vez.

Em todos os cenários vale o invariante final: `wallet.balance == saldo reconstruído pelo ledger`.

## API

Todos os valores monetários são strings decimais: `{ "amount": "25.00", "currency": "BRL" }`.

```bash
curl -X POST localhost:3000/wallets \
  -H 'content-type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'
```

```bash
curl -X POST localhost:3000/wagering/transactions \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"<id da wallet>","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
```

| Método e rota | Descrição |
|---|---|
| `POST /wallets` | Cria a wallet. Saldo inicial maior que zero gera a transação interna `OPENING` com lançamento `CREDIT` na mesma transação SQL |
| `GET /wallets/:walletId` | Consulta a wallet |
| `GET /wallets/:walletId/ledger?cursor=&limit=` | Extrato com cursor opaco e estável (mais recente primeiro, `limit` de 1 a 200, padrão 50) |
| `POST /wagering/transactions` | Submete uma transação. Exige o header `Idempotency-Key` |
| `GET /wagering/transactions/:transactionId` | Consulta por id interno |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | Consulta pelo id do provedor |
| `POST /wallets/:walletId/reconciliation` | Compara o saldo guardado com o saldo reconstruído pelo ledger. Divergência é sinalizada, logada e contada, nunca corrigida |
| `GET /health/live` | Processo vivo |
| `GET /health/ready` | PostgreSQL e SQS alcançáveis. Retorna 503 durante o shutdown |
| `GET /metrics` | Métricas no formato Prometheus |

`REFUND` e `ROLLBACK` exigem `referenceExternalTransactionId` no corpo.

### Códigos de status HTTP

O mapa é o mesmo em todos os endpoints. O corpo de erro é sempre `{ "code", "message", "retryable" }`, então o provedor decide se pode reenviar sem interpretar texto.

| Situação | HTTP | `code` / corpo | O provedor deve |
|---|---|---|---|
| Processada pela primeira vez | 201 | `status: PROCESSED` | seguir |
| Replay de transação já processada | 200 | `idempotentReplay: true` | seguir |
| Aguardando a transação referenciada | 202 | `status: PENDING_REFERENCE` | esperar, o sistema reprocessa |
| Rejeição por regra de negócio | 422 | `status: REJECTED` + `failureCode` | não reenviar igual; corrigir ou desistir |
| Payload inválido | 400 | `INVALID_PAYLOAD` | corrigir o payload |
| Conflito de idempotência / wallet duplicada | 409 | `IDEMPOTENCY_CONFLICT`, `WALLET_ALREADY_EXISTS` | não reenviar |
| Recurso inexistente | 404 | `NOT_FOUND`, `WALLET_NOT_FOUND` | corrigir o id |
| Falha transitória de infraestrutura | 503 + `Retry-After` | `TEMPORARILY_UNAVAILABLE` | reenviar com a mesma key |
| Erro inesperado | 500 | `INTERNAL_ERROR` | reenviar com cautela |

## Processamento por SQS

O consumidor lê `wager-transactions.fifo` e reutiliza o mesmo caso de uso da entrada HTTP. Formato da mensagem:

```json
{
  "messageId": "msg-123",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-07-29T15:00:00.000Z",
  "data": {
    "providerId": "provider-a",
    "externalTransactionId": "transaction-123",
    "idempotencyKey": "provider-a:transaction-123",
    "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
    "walletId": "0192f291-27dd-7d3f-8071-5f8685deef37",
    "roundId": "round-987",
    "gameId": "fortune-chimp",
    "kind": "BET",
    "money": { "amount": "25.00", "currency": "BRL" }
  }
}
```

Use o `walletId` como `MessageGroupId`. Os eventos de integração (`WagerTransactionProcessed`, `WagerTransactionRejected`, `WalletBalanceChanged`, `WagerTransactionPendingReference`) saem em `wager-events.fifo`.

## Configuração (variáveis de ambiente)

Todas têm valor padrão que funciona com o `docker-compose.yml` do projeto. Veja também [.env.example](.env.example).

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `3000` | Porta HTTP |
| `DATABASE_URL` | `postgres://wagering:wagering@localhost:5434/wagering` | Conexão com o PostgreSQL |
| `DB_POOL_MAX` | `10` | Conexões por instância. **Instâncias × este valor precisa ficar abaixo do `max_connections` do Postgres** |
| `AWS_ENDPOINT_URL` | `http://localhost:4566` | Endpoint do SQS (LocalStack) |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `us-east-1`, `test`, `test` | Credenciais do LocalStack |
| `QUEUE_REQUESTS`, `QUEUE_REQUESTS_DLQ`, `QUEUE_EVENTS` | nomes `.fifo` acima | Nomes das filas |
| `QUEUE_VISIBILITY_TIMEOUT_SECONDS` | `30` | Visibility timeout da fila de entrada |
| `CONSUMER_WAIT_SECONDS` | `5` | Long polling do consumidor |
| `OUTBOX_POLL_INTERVAL_MS` | `500` | Intervalo do publisher da outbox quando está ocioso |
| `OUTBOX_BATCH_SIZE`, `OUTBOX_SEND_CONCURRENCY` | `100`, `4` | Eventos por ciclo do publisher e chamadas `SendMessageBatch` em paralelo |
| `PENDING_REFERENCE_POLL_INTERVAL_MS` | `1000` | Intervalo do worker de referências pendentes |
| `REFERENCE_MAX_ATTEMPTS` | `10` | Tentativas antes de rejeitar com `REFERENCE_NOT_FOUND` |
| `REFERENCE_BACKOFF_BASE_SECONDS`, `REFERENCE_BACKOFF_CAP_SECONDS` | `5`, `300` | Backoff exponencial das referências pendentes |
| `CONSUMER_ENABLED`, `OUTBOX_WORKER_ENABLED`, `PENDING_REFERENCE_WORKER_ENABLED` | ligados | `0` desliga aquele papel no processo (útil para separar instâncias) |
| `LOG_SILENT` | desligado | `1` silencia os logs JSON (usado nos testes) |
| `FAULT_CRASH_BEFORE_ACK` | desligado | **Só para testes.** `1` mata o processo entre o commit e o ack da mensagem |

## Solução de problemas

- **`bun run dev` usa `--watch`** (reinicia o processo inteiro). Evite `--hot`: ele recria o app a cada arquivo salvo sem fechar o pool anterior e vaza conexões do PostgreSQL.
- **O LocalStack some ou os testes de fila falham com `ECONNREFUSED`:** numa VM de 2 GB ele pode ser morto por falta de memória depois de muitas execuções de teste (cada teste cria filas de nome único). Reinicie com `bun run db:up`.

## Autenticação

Não está implementada: o desafio aceita essa decisão desde que ela seja documentada. O ponto de extensão existe em `src/auth/` (`AuthGuard` global + `ProviderIdentityPort`), `/health/*` e `/metrics` são públicos, e o desenho que seria adotado está em [ARCHITECTURE.md](ARCHITECTURE.md#autenticação).

## Limitações conhecidas

- Uma wallet quente fica em ~245 transações por segundo (o lock pessimista serializa a wallet) e, nela, o lag da outbox sob carga sustentada continua em ~8 s por desenho. Nas wallets distribuídas o lag da outbox sob carga é de ~1 s. Detalhes, A/B e análise em [docs/LOAD-TEST.md](docs/LOAD-TEST.md).
- Sem autenticação real (veja acima).
- Os testes rodam contra o LocalStack, que não reproduz todos os detalhes do SQS real.

A lista completa de trade-offs está em [ARCHITECTURE.md](ARCHITECTURE.md#trade-offs-e-limitações).
