import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module";
import { setupTestOrm, testDatabaseUrl } from "../test/test-database";
import type { ProviderIdentityPort } from "./provider-identity.port";

const strictIdentity: ProviderIdentityPort = {
  authenticate: async (header) =>
    header === "Bearer provider-a-token"
      ? { providerId: "provider-a" }
      : undefined,
};

let app: INestApplication;
let baseUrl: string;
let closeOrm: () => Promise<void>;

beforeAll(async () => {
  const orm = await setupTestOrm();
  closeOrm = () => orm.close();
  app = await NestFactory.create(
    AppModule.forRoot({
      databaseUrl: testDatabaseUrl(),
      messaging: false,
      providerIdentity: strictIdentity,
    }),
    { logger: false },
  );
  await app.listen(0);
  baseUrl = await app.getUrl();
});

afterAll(async () => {
  await app.close();
  await closeOrm();
});

const get = async (path: string, authorization?: string) => {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: authorization ? { authorization } : {},
  });
  return { status: response.status, text: await response.text() };
};

describe("ponto de extensão de autenticação (ProviderIdentityPort)", () => {
  test("com um provedor de identidade real plugado, sem credencial é 401", async () => {
    const response = await get(`/wallets/${Bun.randomUUIDv7()}`);

    expect(response.status).toBe(401);
    expect(JSON.parse(response.text)).toEqual({
      code: "UNAUTHORIZED",
      message: "Authentication required",
      retryable: false,
    });
  });

  test("credencial inválida também é 401", async () => {
    const response = await get(
      `/wallets/${Bun.randomUUIDv7()}`,
      "Bearer errado",
    );
    expect(response.status).toBe(401);
  });

  test("credencial válida passa pelo guard e chega à regra de negócio", async () => {
    const response = await get(
      `/wallets/${Bun.randomUUIDv7()}`,
      "Bearer provider-a-token",
    );
    expect(response.status).toBe(404);
  });

  test("health e métricas continuam abertos, sem credencial", async () => {
    expect((await get("/health/live")).status).toBe(200);
    expect((await get("/health/ready")).status).toBe(200);
    expect((await get("/metrics")).status).toBe(200);
  });
});
