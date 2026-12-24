import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { CryptoModule } from "../crypto/crypto.module";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { GithubOAuthController } from "./github-oauth.controller";
import { GithubOAuthService } from "./github-oauth.service";
import { OidcController } from "./oidc.controller";
import { OidcService } from "./oidc.service";
import { JwtStrategy } from "./strategies/jwt.strategy";
import { PasskeysController } from "./passkeys.controller";
import { PasskeysService } from "./passkeys.service";
import { TotpService } from "./totp.service";
import { TwoFactorPolicyService } from "./two-factor-policy.service";

@Module({
  imports: [PassportModule, JwtModule.register({}), CryptoModule],
  controllers: [AuthController, GithubOAuthController, OidcController, PasskeysController],
  providers: [AuthService, GithubOAuthService, OidcService, PasskeysService, TotpService, TwoFactorPolicyService, JwtStrategy],
  exports: [AuthService, TwoFactorPolicyService],
})
export class AuthModule {}
