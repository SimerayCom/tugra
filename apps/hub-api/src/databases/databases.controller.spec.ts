import "reflect-metadata";
import type { CallHandler, ExecutionContext, NestInterceptor } from "@nestjs/common";
import { firstValueFrom, of } from "rxjs";
import type { Database } from "@prisma/client";
import { DatabasesController } from "./databases.controller";
import { DatabasesService } from "./databases.service";
import { setLicensedEdition } from "../common/edition";
import { McpService } from "../mcp/mcp.service";
import type { AuditService } from "../audit/audit.service";

const PW = "pw-Sentinel/42@x";
const row = (engine: string) =>
  ({
    id: "db1", teamId: "t1", serverId: "s1", name: "main", engine, version: "16", image: "postgres:16", port: 5432, hostPort: 15432,
    credentials: `enc:${JSON.stringify({ username: "tugra", password: PW, database: "main" })}`, status: "RUNNING", createdAt: new Date(),
  }) as unknown as Database;

/** The view a member with the databases permission gets for a database that has a public port on a server with a known address. */
function view(engine: string) {
  const crypto = { decrypt: (s: string) => s.replace(/^enc:/, "") };
  const none = {} as never;
  const svc = new DatabasesService(none, none, none, none, none, none, crypto as never, none, none);
  return (svc as unknown as { view(...a: unknown[]): Record<string, unknown> }).view(row(engine), "OWNER", true, undefined, "203.0.113.9");
}

function rest(scopes: string[], body: unknown): Promise<unknown> {
  const [interceptor] = Reflect.getMetadata("__interceptors__", DatabasesController) as NestInterceptor[];
  const ctx = { getType: () => "http", switchToHttp: () => ({ getRequest: () => ({ user: { scopes } }) }) } as unknown as ExecutionContext;
  return firstValueFrom(interceptor.intercept(ctx, { handle: () => of(body) } as CallHandler) as never);
}

async function mcp(scopes: string[], tool: string, data: unknown): Promise<string> {
  const none = {} as never;
  const databases = { get: async () => data, list: async () => [data] } as never;
  const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const svc = new McpService(none, none, none, none, none, none, none, databases, none, none, none, none, none, none, none, none, none, none, none, none, none, none, audit);
  const res = (await svc.handle({ userId: "u1", scopes }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { id: "db1" } } })) as {
    result: { content: { text: string }[] };
  };
  return res.result.content[0].text;
}

const forms = [PW, encodeURIComponent(PW)];
const expectNone = (text: string) => forms.forEach((f) => expect(text).not.toContain(f));

describe("database view per token scope", () => {
  const ENGINES = ["POSTGRES", "MYSQL", "MONGO", "REDIS"];

  it.each(ENGINES)("%s: REST answers a read or write token without connection credentials, in every field", async (engine) => {
    const v = view(engine);
    expect(JSON.stringify(v)).toContain(encodeURIComponent(PW)); // the member's own view does carry them
    for (const scopes of [["read"], ["write"], ["deploy"], ["read", "write", "deploy", "read:logs", "delete"]]) {
      expectNone(JSON.stringify(await rest(scopes, v)));
      expectNone(JSON.stringify(await rest(scopes, [v])));
    }
  });

  it("keeps the shape: the same keys, and the non-secret address details still there", async () => {
    const v = view("POSTGRES");
    const out = (await rest(["read"], v)) as Record<string, unknown>;
    expect(Object.keys(out).sort()).toEqual(Object.keys(v).sort());
    expect(out).toMatchObject({ publicUri: null, publicHost: "203.0.113.9", hostPort: 15432, name: "main" });
  });

  it("leaves the view unchanged for a session and for a token that may read secrets", async () => {
    const v = view("POSTGRES");
    for (const scopes of [["*"], ["admin"], ["read:secrets"]]) expect(await rest(scopes, v)).toEqual(v);
  });

  it.each(ENGINES)("%s: the MCP database tools return no connection credentials for any scope", async (engine) => {
    const v = view(engine);
    for (const scopes of [["read"], ["admin"], ["*"]]) {
      for (const tool of ["get_database", "list_databases"]) {
        const text = await mcp(scopes, tool, v);
        expect(text).toContain("203.0.113.9");
        expectNone(text);
      }
    }
  });
});

describe("a password from a secret store", () => {
  const ORIGINAL = process.env.TUGRA_EDITION;
  afterEach(() => {
    setLicensedEdition(null);
    if (ORIGINAL === undefined) delete process.env.TUGRA_EDITION;
    else process.env.TUGRA_EDITION = ORIGINAL;
  });

  it("needs Pro, as binding one to an app does; creating a database without it does not", async () => {
    delete process.env.TUGRA_EDITION;
    const create = jest.fn().mockResolvedValue({ id: "db1" });
    const controller = new DatabasesController({ create } as unknown as DatabasesService);
    const user = { userId: "u1" } as never;
    const body = { name: "orders", serverId: "s1", engine: "POSTGRES" as const };
    const withStore = { ...body, passwordFrom: { providerId: "sp1", remoteKey: "secret/orders#DB_PASSWORD" } };
    expect(() => controller.create(user, withStore)).toThrow(/pro edition/);
    expect(create).not.toHaveBeenCalled();
    await controller.create(user, body);
    process.env.TUGRA_EDITION = "pro";
    await controller.create(user, withStore);
    expect(create.mock.calls.map((c) => c[1])).toEqual([body, withStore]);
  });
});
