import type {
  ProviderIdentity,
  ProviderIdentityPort,
} from "./provider-identity.port";

export class NoopProviderIdentity implements ProviderIdentityPort {
  async authenticate(): Promise<ProviderIdentity | undefined> {
    return { providerId: "anonymous" };
  }
}
