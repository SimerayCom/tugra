import { Module } from "@nestjs/common";
import { CatalogModule } from "../catalog/catalog.module";
import { CryptoModule } from "../crypto/crypto.module";
import { PolicyAdminController, AppPolicyController } from "./policy.controller";
import { PolicyExceptionsService } from "./policy-exceptions.service";
import { PolicyImpactService } from "./policy-impact.service";

@Module({
  imports: [CatalogModule, CryptoModule],
  controllers: [PolicyAdminController, AppPolicyController],
  providers: [PolicyImpactService, PolicyExceptionsService],
  exports: [PolicyImpactService, PolicyExceptionsService],
})
export class PolicyModule {}
