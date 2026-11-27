import { type DynamicModule, Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AuthGuard } from "./auth.guard";
import { NoopProviderIdentity } from "./noop-provider-identity";
import {
  PROVIDER_IDENTITY,
  type ProviderIdentityPort,
} from "./provider-identity.port";

@Module({})
export class AuthModule {
  static forRoot(identity?: ProviderIdentityPort): DynamicModule {
    return {
      module: AuthModule,
      providers: [
        {
          provide: PROVIDER_IDENTITY,
          useValue: identity ?? new NoopProviderIdentity(),
        },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
    };
  }
}
