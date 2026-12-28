import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { map, tap, type Observable } from "rxjs";
import { noteSecretRead, type SecretKind } from "../secret-safety/secret-reads";
import { canReadSecrets } from "./scopes";

/**
 * Null out named secret fields in a controller's JSON responses UNLESS the caller may read secrets
 * (`read:secrets`/`admin` scope, or a browser session whose scopes are ["*"]). Applied once per resource
 * controller via `@UseInterceptors(new RedactSecretsInterceptor(["webhookSecret", ...]))`, so it covers
 * every view-returning handler — including the objects returned by create/provision/expose mutations —
 * without touching each handler. Only affects scope-limited PATs; sessions see everything unchanged.
 *
 * Field-name based, applied only to THIS controller's own view types, so it never masks an unrelated
 * field. Walks the top level + array elements (view responses are flat objects or arrays of them).
 *
 * With `reads`, a response that does return the `field` of a view is recorded (a list as one entry per team, with how many it held).
 */
@Injectable()
export class RedactSecretsInterceptor implements NestInterceptor {
  constructor(
    private readonly fields: string[],
    private readonly reads?: { kind: SecretKind; field: string },
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== "http") return next.handle();
    const user = ctx.switchToHttp().getRequest()?.user as { userId?: string; scopes?: string[] } | undefined;
    if (canReadSecrets(user?.scopes ?? [])) return this.reads && user?.userId ? next.handle().pipe(tap((body) => this.note(user.userId as string, body))) : next.handle();
    return next.handle().pipe(map((body) => this.redact(body)));
  }

  private note(userId: string, body: unknown): void {
    const { kind, field } = this.reads!;
    const returned = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as Record<string, unknown>)[field] === "string";
    const teamOf = (x: Record<string, unknown>) => (typeof x.teamId === "string" ? x.teamId : null);
    if (!Array.isArray(body)) {
      if (returned(body) && typeof body.id === "string") noteSecretRead({ userId, kind, target: body.id, teamId: teamOf(body) });
      return;
    }
    const perTeam = new Map<string | null, number>();
    for (const x of body.filter(returned)) perTeam.set(teamOf(x), (perTeam.get(teamOf(x)) ?? 0) + 1);
    for (const [teamId, names] of perTeam) noteSecretRead({ userId, kind, target: teamId ?? "list", teamId, names });
  }

  private redact(body: unknown): unknown {
    if (Array.isArray(body)) return body.map((x) => this.redact(x));
    if (body && typeof body === "object") {
      const out = { ...(body as Record<string, unknown>) };
      for (const f of this.fields) if (f in out) out[f] = null;
      return out;
    }
    return body;
  }
}
