import { describe, expect, test } from "bun:test";
import { InboxMessage, InvalidInboxStateError } from "./inbox-message";

const at = new Date("2026-07-29T15:00:00.000Z");
const later = new Date("2026-07-29T15:00:05.000Z");

const receive = () =>
  InboxMessage.receive({
    messageId: "msg-1",
    consumerName: "wager-transaction-consumer",
    payloadHash: "hash-1",
    receivedAt: at,
  });

describe("InboxMessage", () => {
  test("receive nasce não processada", () => {
    const message = receive();

    expect(message.isProcessed()).toBe(false);
    expect(message.processedAt).toBeUndefined();
    expect(message.receivedAt).toEqual(at);
  });

  test("markProcessed registra o momento", () => {
    const message = receive();
    message.markProcessed(later);

    expect(message.isProcessed()).toBe(true);
    expect(message.processedAt).toEqual(later);
  });

  test("processar duas vezes é erro de programação", () => {
    const message = receive();
    message.markProcessed(later);

    expect(() => message.markProcessed(later)).toThrow(InvalidInboxStateError);
  });

  test("matchesPayload compara o hash", () => {
    const message = receive();
    expect(message.matchesPayload("hash-1")).toBe(true);
    expect(message.matchesPayload("outro")).toBe(false);
  });

  test("rehydrate reconstrói uma mensagem já processada sem revalidar", () => {
    const message = InboxMessage.rehydrate({
      messageId: "msg-1",
      consumerName: "c",
      payloadHash: "h",
      receivedAt: at,
      processedAt: later,
    });

    expect(message.isProcessed()).toBe(true);
    expect(message.processedAt).toEqual(later);
  });
});
