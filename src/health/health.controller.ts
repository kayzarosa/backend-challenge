import { Controller, Get, Inject, Res } from "@nestjs/common";
import { Public } from "../auth/public.decorator";
import { HealthService } from "./health";

@Public()
@Controller("health")
export class HealthController {
  constructor(@Inject(HealthService) private readonly health: HealthService) {}

  @Get("live")
  live() {
    return { status: "ok" };
  }

  @Get("ready")
  async ready(
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ) {
    const report = await this.health.readiness();
    res.status(report.status === "ok" ? 200 : 503);
    return report;
  }
}
