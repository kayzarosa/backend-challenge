import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import {
  PROVIDER_IDENTITY,
  type ProviderIdentityPort,
} from "./provider-identity.port";
import { IS_PUBLIC } from "./public.decorator";

interface RequestLike {
  headers: Record<string, string | string[] | undefined>;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(PROVIDER_IDENTITY) private readonly identity: ProviderIdentityPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<RequestLike>();
    const header = request.headers.authorization;
    const identity = await this.identity.authenticate(
      Array.isArray(header) ? header[0] : header,
    );
    if (!identity) throw new UnauthorizedException();
    return true;
  }
}
