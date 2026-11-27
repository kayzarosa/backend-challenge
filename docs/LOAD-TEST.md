# Teste de carga

Este relatório descreve o experimento, o que ele mede, o que ele **não** mede, e o que os resultados dizem sobre o sistema. Não há meta de throughput: o objetivo é entender onde o sistema se comporta bem, onde ele pára de escalar e por quê. Os dados brutos das 3 execuções originais estão em [load-test-results-baseline.json](load-test-results-baseline.json) e os do A/B da outbox em [load-test-results-outbox-ab.json](load-test-results-outbox-ab.json).

Para reproduzir:

```bash
bun run db:up
bun run migration:up
bun run test:load
```

## Resumo

- **Correção sob carga: sem exceções.** Em 3 execuções completas (87.120 respostas), houve **0 erros, 0 conflitos de lock e 0 violações de invariante**. Todo cenário termina conferindo saldo contra ledger, contagem de débitos contra aceitas e soma total dos saldos.
- **Wallets distribuídas:** o throughput sobe de ~620/s (concorrência 8) para ~810/s (32) e estabiliza em ~850/s (96). Acima disso só a latência cresce.
- **Wallet quente (1 wallet): ~245/s e não sobe com a concorrência.** É o custo direto do lock pessimista: operações da mesma wallet são serializadas de propósito.
- **Achado principal: a outbox não acompanhava a escrita sob carga sustentada** (lag de 6 a 12 segundos). Corrigi publicando em lote (`SendMessageBatch`) e medi de novo com um A/B justo: **o lag nas wallets distribuídas caiu de ~9,8 s para ~1,2 s** (seção "Otimização da outbox"). Na wallet quente ele **não mudou**, por desenho.
- **Não foi possível identificar o gargalo das wallets distribuídas.** Descartei duas hipóteses com medição (veja a análise) e deixo as restantes como hipóteses.

## Ambiente

| Item | Valor |
|---|---|
| Máquina | Apple M4, 10 núcleos, 16 GB, macOS (Darwin 27.2.0, arm64) |
| Runtime | Bun 1.4.5 |
| PostgreSQL | 17.11 em container, **configuração padrão** (`max_connections = 100`, `synchronous_commit` ligado), sem ajuste algum |
| SQS | LocalStack 3 em container (não é o SQS real) |
| Máquina virtual dos containers | Colima: Ubuntu 24.04, **2 CPUs e 2 GB de memória**, compartilhados entre PostgreSQL e LocalStack |
| Aplicação | 3 processos do sistema operacional (`bun src/main.ts`), pool de 10 conexões cada (30 no total), logs JSON ligados com a saída descartada |
| Gerador de carga | **na mesma máquina** que os servidores, um processo Bun com `fetch` |
| Ambiente limpo | O script verifica que não há outros clientes ocupando conexões do PostgreSQL e se recusa a rodar se houver |

O banco e as filas dos containers rodam numa VM pequena (2 CPUs), enquanto a aplicação e o gerador usam o Mac diretamente. Isso importa para a interpretação: o lado do banco é o mais apertado.

## Metodologia

- **Carga em malha fechada:** `N` clientes em laço; cada um envia a próxima requisição quando a anterior termina. A concorrência é o parâmetro (8, 32, 96).
- **Cada nível sobe um cluster novo** (3 processos, pool novo, métricas zeradas) e trunca o banco `wagering_load`, dedicado ao teste. As wallets são criadas com saldo alto (1.000.000,00) para que toda aposta seja aceita, e cada aposta é de 1,00.
- **Duração:** 10 segundos por nível. Após o fim da carga, o script espera a outbox esvaziar e mede quanto tempo isso leva.
- **10% de reenvios:** a cada 10ª iteração, o cliente reenvia a requisição anterior com a mesma `Idempotency-Key`. O esperado é a resposta original (`200`, replay). Se uma requisição der erro e o reenvio for a primeira execução bem-sucedida, ele é contabilizado como aceita no reenvio.
- **Cenários:**

| Cenário | O que isola |
|---|---|
| 500 wallets, concorrência 8, 32 e 96 | O sistema escalando com muitas wallets independentes |
| 1 wallet, concorrência 8 e 32 | O pior caso para o lock pessimista (wallet quente) |
| SQS: 1.500 mensagens (mais 150 duplicadas) em 150 wallets, 3 consumidores | A ingestão por fila, com a inbox absorvendo as duplicatas |

- **Medidas:** latência no cliente (p50/p95/p99/máx), latência no servidor (histograma Prometheus, só limites de bucket), espera média pelo lock da wallet, conflitos de lock, retries, lag e pendências da outbox (amostradas a cada 500 ms), tempo para a outbox drenar, e mensagens de erro do servidor.
- **O que é "resp/s":** respostas bem-sucedidas por segundo (`201`, `200` de replay e `422`). Como 10% são replays, que são mais baratos, o throughput de transações **novas** é cerca de 90% desse valor.
- **Repetição:** o experimento completo rodou **3 vezes seguidas**. As tabelas mostram a mediana e a faixa (mínimo–máximo).

## Resultados

Mediana e (faixa) de 3 execuções. Latências medidas no cliente, em milissegundos.

| Cenário | resp/s | p50 | p95 | p99 | espera pelo lock (média) | lag máx da outbox | drenou em |
|---|---|---|---|---|---|---|---|
| 500 wallets, c=8 | 618 (581–623) | 13,0 | 19,8 | 25,8 | 1,0 ms | 6,0 s | 5,8 s |
| 500 wallets, c=32 | 809 (756–845) | 39,4 | 65,0 | 79,0 | 2,1 ms | 11,2 s | 11,3 s |
| 500 wallets, c=96 | 846 (798–849) | 95,1 | 220,7 | 242,1 | 2,3 ms | 12,5 s | 12,5 s |
| **1 wallet, c=8** | 245 (239–248) | 20,0 | 92,3 | 127,9 | 28,6 ms | 7,2 s | 7,3 s |
| **1 wallet, c=32** | 242 (224–242) | 85,2 | 366,7 | 411,8 | 81,8 ms | 8,1 s | 8,1 s |
| SQS (1.500 mensagens) | 257 (233–270) | n/a | n/a | n/a | 1,0 ms | 1,4 s | 0,3 s |

Em todos: **0 erros, 0 conflitos de lock, 0 retries** e invariantes intactas. Os p50/p95/p99 do servidor ficam nos mesmos buckets (por exemplo, 250 ms para o p50 de 96 de concorrência), consistentes com os do cliente, mas só como limite superior.

A variação entre execuções foi de cerca de ±5% a ±7% (o menor valor de c=8 foi 581 contra 623 do maior). Uma única rodada não deve ser lida como número preciso.

### Tamanho do pool de conexões (500 wallets, c=96, 2 repetições)

| `DB_POOL_MAX` por processo | Conexões no total | resp/s |
|---|---|---|
| 4 | 12 | 742 e 767 |
| 10 (padrão) | 30 | 855 e 894 |
| 20 | 60 | 882 e 887 |

Quatro conexões por processo custam ~15% de throughput; passar de 10 para 20 não traz ganho. O padrão de 10 é suficiente neste ambiente.

## Análise

### 1. Correção sob carga

Nas 18 execuções de cenário (6 × 3), todas as invariantes se mantiveram: nenhum saldo diferente do ledger, número de débitos igual ao de respostas `201`, número de transações `BET` igual ao de aceitas mais rejeitadas, e soma total dos saldos exatamente igual à esperada. Os reenvios idempotentes nunca geraram efeito duplo, e as 150 mensagens duplicadas do cenário SQS foram todas absorvidas pela inbox.

Vale um episódio não planejado: numa rodada contaminada por outro cliente que ocupava ~70 das 100 conexões do PostgreSQL, **3.630 requisições receberam 503** (`too many clients`). O cliente reenviou 173 delas com a mesma chave e todas foram aplicadas **exatamente uma vez**, e as invariantes se mantiveram. O contrato de erros (503 retryable) e a idempotência funcionaram juntos sob falha real.

### 2. Wallets distribuídas: o teto em ~850/s

O throughput cresce de 8 para 32 de concorrência (+31%) e quase não cresce de 32 para 96 (+5%), enquanto a latência sobe (p50 de 39 para 95 ms). Isso é fila: com 96 clientes e ~846 respostas por segundo, a lei de Little dá ~113 ms de latência média, coerente com o p50 e o p95 medidos.

**O que descartei com medição:**
- **O gerador de carga não é o gargalo:** usava ~6% de CPU.
- **O `fsync` do commit não é o gargalo:** com `synchronous_commit` desligado no banco de carga, o throughput mudou menos de 5% (725 contra 692/s, ambos medidos antes de eu limpar o ambiente), dentro do ruído.
- **O pool de conexões não é o limite acima de 10 por processo** (tabela acima).

**O que não ficou explicado:** durante a carga, o PostgreSQL usou ~80% de uma CPU (a VM tem 2) e cada processo da aplicação ~50 a 65% de um núcleo, ou seja, nada estava saturado em 100%. O limite pode estar na latência acumulada de muitos passos sequenciais por requisição, na VM, ou em contenção interna do PostgreSQL. Não medi o suficiente para afirmar. Para confirmar, os próximos passos seriam rodar o PostgreSQL fora da VM e comparar, e instrumentar o tempo por etapa do caso de uso.

### 3. Wallet quente: o custo do lock pessimista

Com uma wallet só, o throughput fica em ~245/s tanto com 8 quanto com 32 clientes. O que muda é a latência, que cresce quase linearmente com a concorrência (p50 de 20 para 85 ms) e a espera média pelo lock (de 29 para 82 ms). É o comportamento esperado de uma fila de um servidor só: com 32 clientes e 242/s, a lei de Little dá ~132 ms.

O lock é segurado por cerca de 1/245 s, ou seja, ~4 ms por transação. Numa medição separada, cada ida e volta ao PostgreSQL leva ~0,35 ms e uma requisição sequencial leva ~12 ms, então ~4 ms de lock correspondem a pouco mais de uma dezena de comandos SQL em sequência mais o commit. Esse é o **preço da correção**: a regra de que duas apostas na mesma wallet nunca se atropelam. As formas de reduzi-lo (juntar as duas consultas de idempotência em uma, inserir os eventos da outbox num comando só) ficam como melhoria, e não foram feitas.

### 4. Achado principal: o lag da outbox (resolvido para wallets distribuídas, veja a seção seguinte)

As medições desta seção e as tabelas de "Resultados" são o **estado anterior à otimização** e foram mantidas como histórico.

Sob carga sustentada, a outbox acumula pendências: até ~13.000 eventos e 6 a 12,5 s de lag, e o tempo para drenar depois que a carga pára é praticamente igual ao lag máximo. Os números de uma execução (500 wallets, c=96):

| | Eventos por segundo |
|---|---|
| Produção (2 eventos por aposta aceita) | ~1.530 |
| Capacidade dos 3 publishers (pendentes ÷ tempo de drenagem, com a carga parada) | ~990 |

A produção supera a capacidade, então o backlog cresce enquanto a carga durar. Na wallet quente o efeito é maior por desenho: só o primeiro evento pendente de cada wallet é publicado por rodada (a regra que preserva a ordem por wallet), o que limitou a drenagem a ~270 eventos/s contra ~430 produzidos.

**Isto não é perda nem duplicação** (a outbox continua correta e drena por completo), mas é um limite real de capacidade: o lag é proporcional à duração do pico. Os caminhos para resolver são conhecidos e **não foram implementados**: publicar com `SendMessageBatch` (até 10 mensagens por chamada, hoje é uma por chamada) e publicar wallets diferentes em paralelo dentro do lote. A métrica `wager_outbox_lag_seconds` existe justamente para alertar sobre isso.

### 5. Ingestão por SQS

1.500 mensagens (mais 150 duplicadas) foram processadas de ponta a ponta em ~6 s, cerca de 257 por segundo, com 3 consumidores. Essa taxa inclui envio, recebimento, processamento e confirmação (uma chamada `DeleteMessage` por mensagem). As 150 duplicatas foram reconhecidas pela inbox, sem efeito financeiro. Como a corrida é curta e usa o LocalStack, os números servem para comparar versões do sistema entre si, e não para prever o SQS real.

## Otimização da outbox: antes e depois

**Mudança:** o publisher passou de um `SendMessage` por evento (lote de 20) para `SendMessageBatch` (até 10 mensagens por chamada, 4 chamadas em paralelo, lote de 100), com um único `UPDATE` para marcar os publicados. Falha parcial do lote reagenda só os eventos rejeitados. Isso cobre as duas correções que o relatório sugeria: menos idas ao SQS por evento e wallets diferentes publicadas em paralelo.

**Como medi (A/B):** 3 repetições de cada versão, **alternadas** (antigo, novo, antigo, novo...), com o **LocalStack reiniciado antes de cada rodada** e as filas apagadas ao fim de cada cenário. A versão antiga foi reproduzida por um interruptor temporário que enviava um `SendMessage` por evento; ele foi **removido** depois da medição. Cenários: 500 wallets (c=8, 32, 96) e 1 wallet (c=32). Dados em [load-test-results-outbox-ab.json](load-test-results-outbox-ab.json). Mediana e (faixa).

| Cenário | Versão | resp/s | Lag máx da outbox | Pendentes máx | Drenou em | Publicação por ciclo | Eventos por ciclo |
|---|---|---|---|---|---|---|---|
| 500 wallets, c=8 | antiga | 615 (614–650) | 4,8 s (4,8–26,7) | 5.566 | 4,2 s | 63 ms | 19,6 |
| 500 wallets, c=8 | **lote** | 649 (630–666) | **0,1 s** (0,1–0,1) | 57 | 0,1 s | 6 ms | 9,3 |
| 500 wallets, c=32 | antiga | 810 (794–815) | 9,2 s (8,8–9,3) | 11.238 | 9,2 s | 55 ms | 19,9 |
| 500 wallets, c=32 | **lote** | 850 (817–854) | **0,6 s** (0,6–0,8) | 336 | 0,1 s | 26 ms | 37,1 |
| 500 wallets, c=96 | antiga | 814 (812–830) | 9,8 s (9,6–9,9) | 11.801 | 9,9 s | 51 ms | 19,9 |
| 500 wallets, c=96 | **lote** | 848 (817–850) | **1,2 s** (1,0–1,4) | 669 | 0,1 s | 45 ms | 59,0 |
| 1 wallet, c=32 | antiga | 241 (239–245) | 8,6 s (7,2–8,9) | 2.334 | 8,6 s | 1,6 ms | 1,0 |
| 1 wallet, c=32 | **lote** | 240 (237–243) | 8,2 s (7,9–8,7) | 2.234 | 8,3 s | 1,6 ms | 1,0 |

**Em todas as rodadas: 0 erros e invariantes intactas.**

**O que os números dizem:**
- **Wallets distribuídas: o lag caiu ~8x** (9,8 s para 1,2 s no c=96) e o backlog ~18x (11.801 para 669 pendentes). Depois do fim da carga, a outbox esvazia em ~0,1 s em vez de ~10 s.
- **O lote carrega 3x mais eventos por ciclo** (59 contra 20) gastando um tempo parecido por ciclo, que é o ganho esperado de trocar uma ida ao SQS por evento por uma ida por 10 eventos.
- **O throughput da API subiu ~4-5%** (814 para 848 resp/s no c=96, com faixas que se tocam, então é um efeito pequeno): o publisher antigo, que ficava sempre ocupado, disputava CPU com as requisições.
- **A wallet quente não melhorou, e isso é esperado.** A regra que preserva a ordem por wallet só reivindica o primeiro pendente de cada wallet por ciclo, então uma wallet só publica 1 evento por ciclo e o lote não tem o que agrupar. Esse limite é o custo de uma garantia de ordem simples. O caminho para removê-lo existe (enviar eventos consecutivos da mesma wallet na mesma chamada, que o SQS FIFO mantém em ordem), mas exige tratar falha parcial no meio de um grupo sem violar a ordem, e **não foi implementado**.

**Uma lição de método, que vale mais que o número:** nas primeiras rodadas completas depois da otimização, o lag oscilou entre 1 s e 26 s no mesmo cenário. Eu testei duas explicações e **as duas estavam erradas**: a consulta de claim custa só ~7 ms com 12 mil pendentes (cresce linearmente, sem ser o problema), e o `SendMessageBatch` do LocalStack, isolado, mantém 2 a 4 ms por chamada mesmo com 24 mil mensagens na fila. O que eu tinha era um defeito do **experimento**: cada cenário deixava uma fila de eventos com 10 a 15 mil mensagens que ninguém consome, a memória do LocalStack (numa VM de 2 GB) chegava perto do limite, e o resultado passava a depender do que as rodadas anteriores tinham acumulado. Depois de apagar as filas ao fim de cada cenário e reiniciar o LocalStack entre as rodadas, a variação sumiu (no c=96, 1,0 a 1,4 s entre as 3 repetições). A métrica `wager_outbox_phase_seconds` (tempo de claim, publicação e gravação) foi adicionada nessa investigação e ficou como métrica permanente.

## Limitações do experimento

- **Gerador na mesma máquina.** Ele compete por CPU com os servidores (usou ~6%, pouco, mas não zero).
- **Malha fechada.** Quando o sistema atrasa, os clientes esperam e deixam de enviar requisições novas, o que **subestima a latência de cauda** que um tráfego real (que chega independentemente) sofreria. Uma carga em malha aberta (taxa de chegada fixa) mostraria melhor o comportamento perto da saturação.
- **Curto e sem aquecimento descartado.** São 10 segundos por nível, então não há informação sobre vazamento de memória, crescimento das tabelas ou comportamento de longa duração.
- **Dados pequenos.** As tabelas têm algumas dezenas de milhares de linhas, então não exercita índices e *autovacuum* em tabelas grandes.
- **Só `BET`, sem falta de saldo.** O mix real teria `WIN`, `LOSS`, `REFUND`, `ROLLBACK` e rejeições. Os reenvios são sequenciais; duplicatas **concorrentes** são cobertas pelos testes de concorrência, não por esta carga.
- **PostgreSQL sem ajuste** e **LocalStack no lugar do SQS real.** Os números absolutos valem para este ambiente; as **formas** (platô, serialização da wallet quente, backlog da outbox) são o que deve ser levado.
- **A faixa é de 3 execuções.** Dá uma noção da variação, mas não é uma análise estatística.

## Lições operacionais deste experimento

- **`bun --hot` vazava conexões.** A cada arquivo salvo ele criava um novo app (e um novo pool) sem fechar o anterior; acumulou ~70 conexões ociosas e contaminou uma rodada. O script `dev` agora usa `bun --watch`, e o experimento recusa rodar se outro cliente ocupar conexões demais.
- **O resultado do experimento depende do estado do LocalStack.** O script agora apaga as filas de cada cenário e o A/B reinicia o LocalStack entre as rodadas. Se você rodar o experimento várias vezes seguidas, reinicie o LocalStack (`docker restart wagering-processor-localstack-1`) antes de comparar números.
- **O LocalStack foi morto por falta de memória** (`OOMKilled`) numa VM de 2 GB depois de uma sessão longa em que cada teste cria filas de nome único que não são apagadas. Se isso acontecer, reinicie com `bun run db:up` (ou `docker compose restart localstack`).
