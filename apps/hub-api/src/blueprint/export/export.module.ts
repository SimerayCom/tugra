import { Module } from "@nestjs/common";
import { CryptoModule } from "../../crypto/crypto.module";
import { ProjectExportController } from "./export.controller";
import { ProjectExportService } from "./export.service";

@Module({ imports: [CryptoModule], controllers: [ProjectExportController], providers: [ProjectExportService], exports: [ProjectExportService] })
export class BlueprintExportModule {}
