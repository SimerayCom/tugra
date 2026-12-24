import { BadRequestException, Injectable } from "@nestjs/common";
import { InfisicalApiClient, infisicalPathKey, parseInfisicalLocator, parseInfisicalPath } from "./infisical-api.client";
import { VaultApiClient, parseVaultLocator, parseVaultPath } from "./vault-api.client";

export const SECRET_STORE_KINDS = ["vault", "infisical"] as const;
export type SecretStoreKind = (typeof SECRET_STORE_KINDS)[number];

export const isSecretStoreKind = (kind: string): kind is SecretStoreKind => (SECRET_STORE_KINDS as readonly string[]).includes(kind);

/** Reads secrets from one connected store. */
export interface SecretStoreReader {
  one(remoteKey: string): Promise<string>;
  fields(remotePath: string): Promise<Record<string, unknown>>;
}

/**
 * The one place that knows the store kinds. A provider's credential is a single encrypted text: Vault's token as it is, Infisical's client
 * ID and secret as JSON. Nothing here logs or returns it.
 */
@Injectable()
export class SecretStoresService {
  constructor(
    private readonly vault: VaultApiClient,
    private readonly infisical: InfisicalApiClient,
  ) {}

  /** The text to encrypt for a new credential. `current` (decrypted) lends its client ID when only the secret is replaced. */
  credential(kind: SecretStoreKind, input: { token: string; clientId?: string }, current?: string): string {
    if (kind !== "infisical") {
      if (input.clientId !== undefined) throw new BadRequestException("a client ID applies to Infisical only");
      return input.token;
    }
    const clientId = input.clientId ?? (current ? identity(current).clientId : undefined);
    if (!clientId) throw new BadRequestException("Infisical needs the machine identity's client ID and client secret");
    return JSON.stringify({ clientId, clientSecret: input.token });
  }

  async verify(kind: SecretStoreKind, address: string, credential: string): Promise<{ valid: boolean }> {
    if (kind !== "infisical") return this.vault.verify(address, credential);
    const { clientId, clientSecret } = identity(credential);
    return this.infisical.verify(address, clientId, clientSecret);
  }

  /** Signs in on the first read and once only, however many secrets a deploy needs. */
  reader(kind: SecretStoreKind, address: string, credential: string): SecretStoreReader {
    if (kind !== "infisical") {
      return {
        one: (key) => this.vault.fetchSecret(address, credential, key),
        fields: (path) => this.vault.fetchSecretFields(address, credential, path),
      };
    }
    let session: Promise<string> | undefined;
    const token = () => {
      const { clientId, clientSecret } = identity(credential);
      return (session ??= this.infisical.signIn(address, clientId, clientSecret));
    };
    return {
      one: async (key) => this.infisical.fetchSecret(address, await token(), key),
      fields: async (path) => this.infisical.fetchSecretFields(address, await token(), path),
    };
  }

  /** Check a locator before it is stored, and give the text to store. Throws a secret-free error. */
  locator(kind: SecretStoreKind, remoteKey: string, wholePath: boolean): string {
    if (kind === "infisical") {
      if (wholePath) return infisicalPathKey(parseInfisicalPath(remoteKey));
      const one = parseInfisicalLocator(remoteKey);
      return `${infisicalPathKey(one)}#${one.name}`;
    }
    if (wholePath) {
      const { mount, path } = parseVaultPath(remoteKey);
      return `${mount}/${path}`;
    }
    parseVaultLocator(remoteKey);
    return remoteKey;
  }
}

function identity(credential: string): { clientId: string; clientSecret: string } {
  let v: { clientId?: unknown; clientSecret?: unknown } = {};
  try {
    v = JSON.parse(credential) as typeof v;
  } catch {
    // not ours: reported below without the text
  }
  if (typeof v?.clientId !== "string" || typeof v?.clientSecret !== "string") throw new BadRequestException("the stored Infisical credential cannot be read: enter the client ID and secret again");
  return { clientId: v.clientId, clientSecret: v.clientSecret };
}
