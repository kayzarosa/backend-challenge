import { Controller, Get, Inject, Res } from "@nestjs/common";
import { Public } from "../../auth/public.decorator";
import type { PromMetrics } from "./prom-metrics";
import { METRICS } from "./tokens";

@Public()
@Controller("metrics")
export class MetricsController {
  constructor(@Inject(METRICS) private readonly metrics: PromMetrics) {}

  @Get()
  async scrape(
    @Res({ passthrough: true }) res: {
      setHeader(n: string, v: string): unknown;
    },
  ) {
    res.setHeader("content-type", this.metrics.registry.contentType);
    return this.metrics.render();
  }
}
