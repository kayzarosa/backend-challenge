import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { JsonLogger } from "./shared/infrastructure/json-logger";

async function bootstrap() {
  const app = await NestFactory.create(AppModule.forRoot(), {
    logger: new JsonLogger(),
  });
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000));
}

bootstrap();
