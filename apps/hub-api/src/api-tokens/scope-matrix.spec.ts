import "reflect-metadata";
import { REQUIRE_SCOPES } from "./require-scopes.decorator";
import { scopeSatisfies, type Scope } from "./scopes";
import { BulkController } from "../bulk/bulk.controller";
import { AppMovesController } from "../app-moves/app-moves.controller";
import { ProjectMovesController } from "../project-moves/project-moves.controller";
import { ProvisioningController } from "../cloud/provisioning.controller";
import { ServersController } from "../servers/servers.controller";
import { ApplicationsController } from "../applications/applications.controller";

/**
 * The token-scope matrix of the routes that run code on a host, destroy data, spend money or hand out a secret. A personal access token
 * must hold the listed tier for each; a weaker token is refused. A change here is a security decision: it has to be made on purpose.
 */
const MATRIX: Array<[string, object, string, Scope[]]> = [
  ["root shell on every chosen host", BulkController, "run", ["admin"]],
  ["output of that root shell", BulkController, "get", ["read", "read:secrets"]],
  ["move an app to another server", AppMovesController, "start", ["deploy"]],
  ["cancel an app move", AppMovesController, "cancel", ["deploy"]],
  ["delete a move's archived source data", AppMovesController, "purgeSource", ["admin"]],
  ["move a whole project", ProjectMovesController, "start", ["deploy"]],
  ["cancel a project move", ProjectMovesController, "cancel", ["deploy"]],
  ["roll a project move back", ProjectMovesController, "rollback", ["deploy"]],
  ["delete a project move's safety copy", ProjectMovesController, "purge", ["admin"]],
  ["create a billable cloud server", ProvisioningController, "provision", ["deploy"]],
  ["add a server (answer carries its enroll token)", ServersController, "create", ["write", "read:secrets"]],
  ["add many servers (answers carry enroll tokens)", ServersController, "createBulk", ["write", "read:secrets"]],
  ["docker options (run at the next deploy)", ApplicationsController, "setDockerOptions", ["deploy"]],
  ["pre/post deploy commands", ApplicationsController, "setDeployHooks", ["deploy"]],
  ["container entrypoint/command", ApplicationsController, "setContainerCommand", ["deploy"]],
  ["compose file", ApplicationsController, "setComposeFile", ["deploy"]],
  ["build source", ApplicationsController, "setSource", ["deploy"]],
  ["host bind mounts", ApplicationsController, "setHostMounts", ["deploy"]],
  ["read-only root file system (how the container runs)", ApplicationsController, "setReadOnlyRootfs", ["deploy"]],
  ["stored logs (masked unless the token reads secrets)", ApplicationsController, "appLogHistory", ["read:logs"]],
  ["container logs (masked unless the token reads secrets)", ApplicationsController, "appLogs", ["read:logs"]],
  ["live container logs stay raw-only", ApplicationsController, "streamContainerLogs", ["read:secrets"]],
  ["log download stays raw-only", ApplicationsController, "downloadLogs", ["read:secrets"]],
];

const required = (ctrl: object, method: string): Scope[] | undefined =>
  Reflect.getMetadata(REQUIRE_SCOPES, (ctrl as { prototype: Record<string, object> }).prototype[method]) as Scope[] | undefined;
const passes = (tokenScopes: string[], need: Scope[]): boolean => need.every((r) => scopeSatisfies(tokenScopes, r));

describe("token scope matrix of the sensitive routes", () => {
  for (const [what, ctrl, method, need] of MATRIX) {
    it(`${what}: needs ${need.join(" + ")}`, () => {
      expect(required(ctrl, method)).toEqual(need);
      // a token without the tier is refused, one with it (or admin) passes
      expect(passes(["read", "write"], need)).toBe(need.every((s) => s === "read" || s === "write"));
      expect(passes(["admin"], need)).toBe(true);
      expect(passes([...need], need)).toBe(true);
    });
  }
  it("a write-only token can no longer plant code that runs at the next deploy, start a move or a machine, or open a root shell", () => {
    for (const [, ctrl, method, need] of MATRIX) {
      if (need.includes("deploy") || need.includes("admin") || need.includes("read:secrets")) expect(passes(["write"], required(ctrl, method)!)).toBe(false);
    }
  });
});
