import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { map, Observable } from "rxjs";
import { projectConfinement } from "../common/project-confinement";
import { teamConfinement } from "../common/team-confinement";
import { PROJECT_TOKEN_ACCESS, projectTokenView, type ProjectTokenAccess } from "./project-token";

/**
 * Runs a request made with a project token inside its project, and keeps only the allowed fields of the answer. ApiAuthGuard has already
 * refused every route that is not opened to such a token. Registered globally; the handler is subscribed inside `run()`, so it and
 * everything it awaits see the confinement (same pattern as PortalSurfaceInterceptor).
 */
@Injectable()
export class ProjectTokenInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== "http") return next.handle();
    const project = ctx.switchToHttp().getRequest()?.user?.project as { id: string; teamId: string; logs: boolean } | undefined;
    if (!project) return next.handle();
    const access = Reflect.getMetadata(PROJECT_TOKEN_ACCESS, ctx.getHandler()) as ProjectTokenAccess | undefined;
    const confined = new Observable((subscriber) =>
      teamConfinement.run({ teamId: project.teamId }, () => projectConfinement.run({ projectId: project.id, logs: project.logs }, () => next.handle().subscribe(subscriber))),
    );
    return confined.pipe(map((body) => projectTokenView(body, access?.view)));
  }
}
