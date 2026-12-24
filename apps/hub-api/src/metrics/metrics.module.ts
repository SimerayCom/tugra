import { Module } from "@nestjs/common";
import { CatalogModule } from "../catalog/catalog.module";
import { MetricsService } from "./metrics.service";
import { MetricsLiveService } from "./metrics-live.service";
import { ContainerMetricsService } from "./container-metrics.service";

@Module({
  imports: [CatalogModule],
  providers: [MetricsService, MetricsLiveService, ContainerMetricsService],
  exports: [MetricsService, MetricsLiveService, ContainerMetricsService],
})
export class MetricsModule {}
