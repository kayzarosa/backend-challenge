import {
  DeleteMessageBatchCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import {
  createSqsClient,
  ensureQueues,
  type QueueUrls,
} from "../messaging/infrastructure/sqs";
import { testDatabaseUrl } from "./test-database";

const PROJECT_ROOT = new URL("../..", import.meta.url).pathname;

export interface QueueSet {
  names: { requests: string; requestsDlq: string; events: string };
  urls: QueueUrls;
}

export const createQueueSet = async (
  client: SQSClient,
  prefix: string,
  visibilityTimeoutSeconds = 3,
): Promise<QueueSet> => {
  const names = {
    requests: `${prefix}-req.fifo`,
    requestsDlq: `${prefix}-dlq.fifo`,
    events: `${prefix}-events.fifo`,
  };
  const urls = await ensureQueues(client, names, { visibilityTimeoutSeconds });
  return { names, urls };
};

export interface AppProcess {
  url: string;
  pid: number;
  stderr: string[];
  hasExited(): boolean;
  exited: Promise<number | null>;
  signal(name: NodeJS.Signals): void;
  stop(): Promise<void>;
}

const freePort = (): number => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("") });
  const { port } = server;
  server.stop(true);
  return port as number;
};

export const spawnApp = async (
  queues: QueueSet,
  extraEnv: Record<string, string> = {},
): Promise<AppProcess> => {
  const port = freePort();
  const proc = Bun.spawn(["bun", "src/main.ts"], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: testDatabaseUrl(),
      LOG_SILENT: "1",
      QUEUE_REQUESTS: queues.names.requests,
      QUEUE_REQUESTS_DLQ: queues.names.requestsDlq,
      QUEUE_EVENTS: queues.names.events,
      QUEUE_VISIBILITY_TIMEOUT_SECONDS: "3",
      CONSUMER_WAIT_SECONDS: "1",
      OUTBOX_POLL_INTERVAL_MS: "100",
      PENDING_REFERENCE_POLL_INTERVAL_MS: "200",
      REFERENCE_BACKOFF_BASE_SECONDS: "1",
      ...extraEnv,
    },
    stdout: "ignore",
    stderr: "pipe",
  });

  const stderr: string[] = [];
  const drain = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) stderr.push(decoder.decode(chunk));
  })();
  drain.catch(() => undefined);

  let exited = false;
  const exitedPromise = proc.exited.then(() => {
    exited = true;
    return proc.exitCode;
  });

  const app: AppProcess = {
    url: `http://127.0.0.1:${port}`,
    pid: proc.pid,
    stderr,
    hasExited: () => exited,
    exited: exitedPromise,
    signal: (name) => proc.kill(name),
    stop: async () => {
      if (!exited) proc.kill("SIGKILL");
      await exitedPromise;
    },
  };

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `app exited during startup: ${stderr.join("").slice(-800)}`,
      );
    }
    const res = await fetch(`${app.url}/health/ready`).catch(() => undefined);
    if (res?.status === 200) return app;
    await Bun.sleep(100);
  }
  await app.stop();
  throw new Error(`app did not become ready: ${stderr.join("").slice(-800)}`);
};

export const queueDepth = async (
  client: SQSClient,
  url: string,
): Promise<number> => {
  const result = await client.send(
    new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: [
        "ApproximateNumberOfMessages",
        "ApproximateNumberOfMessagesNotVisible",
        "ApproximateNumberOfMessagesDelayed",
      ],
    }),
  );
  const a = result.Attributes ?? {};
  return (
    Number(a.ApproximateNumberOfMessages ?? 0) +
    Number(a.ApproximateNumberOfMessagesNotVisible ?? 0) +
    Number(a.ApproximateNumberOfMessagesDelayed ?? 0)
  );
};

export const drainBodies = async (
  client: SQSClient,
  url: string,
  rounds = 5,
): Promise<string[]> => {
  const bodies: string[] = [];
  for (let round = 0; round < rounds; round += 1) {
    const result = await client.send(
      new ReceiveMessageCommand({
        QueueUrl: url,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: round === 0 ? 2 : 1,
        VisibilityTimeout: 60,
      }),
    );
    const messages = result.Messages ?? [];
    if (messages.length === 0 && round > 0) break;
    for (const message of messages) bodies.push(message.Body ?? "");
    if (messages.length > 0) {
      await client.send(
        new DeleteMessageBatchCommand({
          QueueUrl: url,
          Entries: messages.map((m, index) => ({
            Id: String(index),
            ReceiptHandle: m.ReceiptHandle ?? "",
          })),
        }),
      );
    }
  }
  return bodies;
};

export { createSqsClient };

export const deleteQueueSet = async (
  client: SQSClient,
  queues: QueueSet,
): Promise<void> => {
  for (const url of Object.values(queues.urls)) {
    try {
      await client.send(new DeleteQueueCommand({ QueueUrl: url }));
    } catch {}
  }
};
