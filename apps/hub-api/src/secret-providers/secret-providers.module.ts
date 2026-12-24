import { Module } from "@nestjs/common";
import { CryptoModule } from "../crypto/crypto.module";
import { SecretProvidersService } from "./secret-providers.service";
import { SecretProvidersController } from "./secret-providers.controller";
import { VaultApiClient } from "./vault-api.client";
import { InfisicalApiClient } from "./infisical-api.client";
import { SecretStoresService } from "./secret-stores.service";

/**
 * External secret-store providers (team-scoped credential) + the stateless Vault and Infisical clients behind
 * SecretStoresService. PrismaService, TeamAccessService and AuditService come from @Global modules; CryptoModule
 * supplies credential encryption. SecretStoresService is exported so ApplicationsModule's AppSecretRefsService can
 * resolve refs at deploy.
 */
@Module({
  imports: [CryptoModule],
  controllers: [SecretProvidersController],
  providers: [SecretProvidersService, SecretStoresService, VaultApiClient, InfisicalApiClient],
  exports: [SecretProvidersService, SecretStoresService],
})
export class SecretProvidersModule {}
