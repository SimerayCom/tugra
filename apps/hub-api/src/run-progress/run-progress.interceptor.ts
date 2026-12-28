import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { Observable } from "rxjs";
import { RUN_KEY, RUN_KEY_HEADER, runContext } from "./run-context";

/** Remembers the id a signed-in client gave its request (x-run-key), so the work it starts can record its progress under it. Anything that is not a UUID is ignored. */
@Injectable()
export class RunProgressInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== "http") return next.handle();
    const req = ctx.switchToHttp().getRequest();
    const key: unknown = req?.headers?.[RUN_KEY_HEADER];
    if (!req?.user || typeof key !== "string" || !RUN_KEY.test(key)) return next.handle();
    return new Observable((subscriber) => runContext.run({ key: key.toLowerCase() }, () => next.handle().subscribe(subscriber)));
  }
}
