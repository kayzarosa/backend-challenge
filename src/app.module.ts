import { MikroOrmModule } from "@mikro-orm/nestjs";
import { type DynamicModule, Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { AuthModule } from "./auth/auth.module";
import type { ProviderIdentityPort } from "./auth/provider-identity.port";
import { HealthModule } from "./health/health.module";
import { MessagingModule } from "./messaging/messaging.module";
import config, { DEFAULT_DATABASE_URL } from "./mikro-orm.config";
import { HttpErrorFilter } from "./shared/infrastructure/http-error.filter";
import { SharedModule } from "./shared/infrastructure/shared.module";
import { WageringModule } from "./wagering/wagering.module";
import { WalletsModule } from "./wallets/wallets.module";

export interface AppOptions {
  databaseUrl?: string;
  messaging?: boolean;
  providerIdentity?: ProviderIdentityPort;
}

@Module({})
export class AppModule {
  static forRoot(options: AppOptions = {}): DynamicModule {
    const { databaseUrl, messaging = true, providerIdentity } = options;
    return {
      module: AppModule,
      imports: [
        MikroOrmModule.forRoot({
          ...config,
          clientUrl:
            databaseUrl ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
        }),
        AuthModule.forRoot(providerIdentity),
        SharedModule,
        WalletsModule,
        WageringModule,
        HealthModule.forRoot({ sqs: messaging }),
        ...(messaging ? [MessagingModule] : []),
      ],
      providers: [{ provide: APP_FILTER, useClass: HttpErrorFilter }],
    };
  }
}
