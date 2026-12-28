import { Module } from "@nestjs/common";
import { Crashlytics } from "../connectors/google/crashlytics";
import { CryptoModule } from "../crypto/crypto.module";
import { ErrorsController } from "../errors/errors.controller";
import { CONNECTORS, ErrorsService } from "../errors/errors.service";
import { ERROR_HOST } from "../errors/host";
import { ErrorStore } from "../errors/store";
import { TugraErrorHost } from "./tugra-error-host";

/** Error tracking as a part of this hub. */
@Module({
  imports: [CryptoModule],
  controllers: [ErrorsController],
  providers: [ErrorStore, ErrorsService, { provide: ERROR_HOST, useClass: TugraErrorHost }, { provide: CONNECTORS, useValue: [new Crashlytics()] }],
  exports: [ErrorStore],
})
export class ErrorsTugraModule {}
