import { Module } from "@nestjs/common";
import { CryptoModule } from "../crypto/crypto.module";
import { RotationController } from "./rotation.controller";
import { RotationService } from "./rotation.service";

@Module({
  imports: [CryptoModule],
  controllers: [RotationController],
  providers: [RotationService],
})
export class SecretSafetyModule {}
