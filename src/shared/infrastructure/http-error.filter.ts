import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
} from "@nestjs/common";
import { mapError } from "./http-error";

interface ResponseLike {
  status(code: number): ResponseLike;
  setHeader(name: string, value: string): unknown;
  json(payload: unknown): unknown;
}

@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<ResponseLike>();
    const mapped = mapError(error);

    if (mapped.retryAfterSeconds !== undefined) {
      response.setHeader("Retry-After", String(mapped.retryAfterSeconds));
    }
    if (mapped.status >= 500) {
      console.error(
        JSON.stringify({
          level: "error",
          msg: "request failed",
          code: mapped.body.code,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    response.status(mapped.status).json(mapped.body);
  }
}
