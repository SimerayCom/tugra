import type { CryptoService } from "../crypto/crypto.service";
import type { PrismaService } from "../prisma/prisma.service";
import { configuredHubUrl } from "../common/hub-url";

/** Where an app sends its OpenTelemetry data. Under /webhooks/, which every documented proxy setup already passes to the hub. */
export const OTLP_PATH = "/webhooks/otlp";
export const TOKEN_HEADER = "x-tugra-token";

/** The variables every OpenTelemetry SDK reads. The token has a header of its own: not every SDK decodes the space in `Bearer …`. */
export function otlpVariables(hubUrl: string, token: string): Record<string, string> {
  return { OTEL_EXPORTER_OTLP_ENDPOINT: `${hubUrl}${OTLP_PATH}`, OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf", OTEL_EXPORTER_OTLP_HEADERS: `${TOKEN_HEADER}=${token}` };
}

/** Does this environment send to this hub, with the token of the app? */
export const sendsHere = (env: Record<string, string>): boolean => env.OTEL_EXPORTER_OTLP_HEADERS?.startsWith(`${TOKEN_HEADER}=`) ?? false;

/** The values to hide in an app's logs. The hub's address and the protocol are no secrets, and hiding them would blank ordinary lines. */
export function secretValuesOf(env: Record<string, string>): string[] {
  if (!sendsHere(env)) return Object.values(env);
  const { OTEL_EXPORTER_OTLP_ENDPOINT: _address, OTEL_EXPORTER_OTLP_PROTOCOL: _protocol, OTEL_EXPORTER_OTLP_HEADERS: header, ...rest } = env;
  return [...Object.values(rest), header!, header!.slice(TOKEN_HEADER.length + 1)];
}

/**
 * What a deploy adds to the environment of an app that collects. Nothing when any exporter variable is already set: the app sends somewhere
 * else then, and must not send this hub's token there. Never throws: a deploy does not depend on it.
 */
export async function observeEnv(prisma: Pick<PrismaService, "appObserve">, crypto: Pick<CryptoService, "decrypt">, appId: string, set: Record<string, string>): Promise<Record<string, string>> {
  try {
    const hub = configuredHubUrl();
    if (!hub || Object.keys(set).some((k) => k.startsWith("OTEL_EXPORTER_OTLP_"))) return {};
    const row = await prisma.appObserve.findUnique({ where: { appId }, select: { enabled: true, tokenEnc: true } });
    return row?.enabled ? otlpVariables(hub, crypto.decrypt(row.tokenEnc)) : {};
  } catch {
    return {};
  }
}
