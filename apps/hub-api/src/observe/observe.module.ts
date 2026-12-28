import { Module } from "@nestjs/common";
import { CryptoModule } from "../crypto/crypto.module";
import { ErrorsTugraModule } from "../errors-tugra/errors-tugra.module";
import { ObserveController, OtlpController } from "./observe.controller";
import { ObserveService } from "./observe.service";

@Module({
  imports: [CryptoModule, ErrorsTugraModule],
  controllers: [ObserveController, OtlpController],
  providers: [ObserveService],
})
export class ObserveModule {}
