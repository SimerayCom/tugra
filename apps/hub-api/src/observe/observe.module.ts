import { Module } from "@nestjs/common";
import { CryptoModule } from "../crypto/crypto.module";
import { ObserveController, OtlpController } from "./observe.controller";
import { ObserveService } from "./observe.service";

@Module({
  imports: [CryptoModule],
  controllers: [ObserveController, OtlpController],
  providers: [ObserveService],
})
export class ObserveModule {}
