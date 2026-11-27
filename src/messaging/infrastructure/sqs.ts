import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";

export const QUEUE_NAMES = {
  requests: "wager-transactions.fifo",
  requestsDlq: "wager-transactions-dlq.fifo",
  events: "wager-events.fifo",
} as const;

export const queueNamesFromEnv = (): Record<
  keyof typeof QUEUE_NAMES,
  string
> => ({
  requests: process.env.QUEUE_REQUESTS ?? QUEUE_NAMES.requests,
  requestsDlq: process.env.QUEUE_REQUESTS_DLQ ?? QUEUE_NAMES.requestsDlq,
  events: process.env.QUEUE_EVENTS ?? QUEUE_NAMES.events,
});

export interface QueueUrls {
  requests: string;
  requestsDlq: string;
  events: string;
}

export const MAX_RECEIVE_COUNT = 5;

export const createSqsClient = (
  endpoint = process.env.AWS_ENDPOINT_URL ?? "http://localhost:4566",
): SQSClient =>
  new SQSClient({
    endpoint,
    region: process.env.AWS_REGION ?? "us-east-1",
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "test",
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "test",
    },
  });

const fifo = { FifoQueue: "true", ContentBasedDeduplication: "false" };

const createQueue = async (
  client: SQSClient,
  name: string,
  attributes: Record<string, string> = {},
): Promise<string> => {
  const result = await client.send(
    new CreateQueueCommand({
      QueueName: name,
      Attributes: { ...fifo, ...attributes },
    }),
  );
  if (!result.QueueUrl) throw new Error(`Could not create queue ${name}`);
  return result.QueueUrl;
};

export interface QueueOptions {
  visibilityTimeoutSeconds?: number;
  maxReceiveCount?: number;
}

export const ensureQueues = async (
  client: SQSClient,
  names: Record<keyof typeof QUEUE_NAMES, string> = queueNamesFromEnv(),
  options: QueueOptions = {},
): Promise<QueueUrls> => {
  const requestsDlq = await createQueue(client, names.requestsDlq);
  const dlqAttributes = await client.send(
    new GetQueueAttributesCommand({
      QueueUrl: requestsDlq,
      AttributeNames: ["QueueArn"],
    }),
  );
  const dlqArn = dlqAttributes.Attributes?.QueueArn;
  if (!dlqArn) throw new Error("DLQ ARN not available");

  const requests = await createQueue(client, names.requests, {
    VisibilityTimeout: String(
      options.visibilityTimeoutSeconds ??
        Number(process.env.QUEUE_VISIBILITY_TIMEOUT_SECONDS ?? 30),
    ),
    RedrivePolicy: JSON.stringify({
      deadLetterTargetArn: dlqArn,
      maxReceiveCount: options.maxReceiveCount ?? MAX_RECEIVE_COUNT,
    }),
  });
  const events = await createQueue(client, names.events);
  return { requests, requestsDlq, events };
};
