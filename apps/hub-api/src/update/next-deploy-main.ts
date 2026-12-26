import { gzipSync } from "node:zlib";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { TemplateCatalogService } from "../catalog/template-catalog.service";
import { CryptoService } from "../crypto/crypto.service";
import { PrismaKeyringStore } from "../crypto/keyring.store";
import type { PrismaService } from "../prisma/prisma.service";
import { fitReport, nextDeployReport, type NextDeployReport } from "./next-deploy";
import { readsOlderSchema } from "./older-schema";
import { NEXT_DEPLOY_MARKER, NEXT_DEPLOY_MAX } from "./release-check-script";

/**
 * `node dist/update/next-deploy-main.js`: run from a release's image BEFORE the hub is updated to it, against the database the installed
 * release still uses. Prints which apps this release would refuse at their next deploy. It only reads: the connection itself is
 * read-only, and the schema may be older than this build.
 */
export function readOnlyUrl(raw: string): string {
  const url = new URL(raw);
  url.searchParams.set("options", "-c default_transaction_read_only=on -c statement_timeout=60000");
  url.searchParams.set("connection_limit", "2");
  return url.toString();
}

const encode = (r: NextDeployReport) => gzipSync(JSON.stringify(r)).toString("base64");

async function main(): Promise<void> {
  Logger.overrideLogger(false); // the marker line is the only output
  const client = new PrismaClient({ datasourceUrl: readOnlyUrl(process.env.DATABASE_URL ?? "") });
  try {
    const prisma = (await readsOlderSchema(client)) as unknown as PrismaService;
    const crypto = new CryptoService(new ConfigService(), new PrismaKeyringStore(prisma));
    await crypto.onModuleInit();
    const catalog = new TemplateCatalogService(prisma);
    await catalog.onModuleInit();
    const report = fitReport(await nextDeployReport({ prisma, crypto, catalog }), (r) => encode(r).length <= NEXT_DEPLOY_MAX);
    process.stdout.write(`${NEXT_DEPLOY_MARKER}${encode(report)}\n`);
  } finally {
    await client.$disconnect();
  }
}

if (require.main === module) {
  main().catch((e: unknown) => {
    // the class of the error only: a message could carry a connection string or a stored value
    process.stderr.write(`next-deploy: ${(e as Error)?.name ?? "error"} ${String((e as { code?: unknown })?.code ?? "")}\n`);
    process.exit(1);
  });
}
