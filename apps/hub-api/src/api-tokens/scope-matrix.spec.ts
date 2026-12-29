import "reflect-metadata";
import { REQUIRE_SCOPES } from "./require-scopes.decorator";
import { scopeSatisfies, type Scope } from "./scopes";
import { BulkController } from "../bulk/bulk.controller";
import { AppMovesController } from "../app-moves/app-moves.controller";
import { ProjectMovesController } from "../project-moves/project-moves.controller";
import { ProvisioningController } from "../cloud/provisioning.controller";
import { CoolifyCleanupController } from "../coolify-cleanup/coolify-cleanup.controller";
import { OobController } from "../cloud/oob.controller";
import { ServersController } from "../servers/servers.controller";
import { TestProfilesController, TestRunsController, TestWorkersController } from "../test-runs/test-runs.controller";
import { ApplicationsController } from "../applications/applications.controller";
import { DomainDiagnosisController } from "../dns/domain-diagnosis.controller";
import { ClustersController } from "../clusters/clusters.controller";
import { RotationController } from "../secret-safety/rotation.controller";
import { ObserveController } from "../observe/observe.controller";
import { ErrorsController } from "../errors/errors.controller";
import { ProjectExportController } from "../blueprint/export/export.controller";
import { ProjectFileController } from "../blueprint/apply/apply.controller";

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
  ["roll a server back to a provider snapshot", OobController, "rollbackSnapshot", ["admin"]],
  ["archive and delete the last Coolify folders", CoolifyCleanupController, "leftovers", ["admin"]],
  ["delete a provider snapshot", OobController, "deleteSnapshot", ["admin"]],
  ["add a server (answer carries its enroll token)", ServersController, "create", ["write", "read:secrets"]],
  ["add many servers (answers carry enroll tokens)", ServersController, "createBulk", ["write", "read:secrets"]],
  ["docker options (run at the next deploy)", ApplicationsController, "setDockerOptions", ["deploy"]],
  ["pre/post deploy commands", ApplicationsController, "setDeployHooks", ["deploy"]],
  ["container entrypoint/command", ApplicationsController, "setContainerCommand", ["deploy"]],
  ["compose file", ApplicationsController, "setComposeFile", ["deploy"]],
  ["build source", ApplicationsController, "setSource", ["deploy"]],
  ["host bind mounts", ApplicationsController, "setHostMounts", ["deploy"]],
  ["cluster and replicas (leaving a cluster takes the service down)", ApplicationsController, "setClusterConfig", ["deploy"]],
  ["empty a swarm node", ClustersController, "drainNode", ["deploy"]],
  ["read-only root file system (how the container runs)", ApplicationsController, "setReadOnlyRootfs", ["deploy"]],
  ["TUGRA_PROXY_CIDR (the container's environment at the next deploy)", ApplicationsController, "setProxyCidrEnv", ["deploy"]],
  ["collect OpenTelemetry data (the container's environment at the next deploy)", ObserveController, "update", ["deploy"]],
  ["a new sending token for OpenTelemetry data", ObserveController, "rotate", ["deploy"]],
  ["the sending token for OpenTelemetry data", ObserveController, "env", ["read:secrets"]],
  ["traces of an app (masked when stored)", ObserveController, "traces", ["read:logs"]],
  ["one trace of an app (masked when stored)", ObserveController, "trace", ["read:logs"]],
  ["OpenTelemetry logs of an app (masked when stored)", ObserveController, "logs", ["read:logs"]],
  ["metrics of an app", ObserveController, "metrics", ["read:logs"]],
  ["errors of apps (masked when stored)", ErrorsController, "groups", ["read:logs"]],
  ["stack traces of an error (masked when stored)", ErrorsController, "group", ["read:logs"]],
  ["resolve an error (the answer has its stack traces)", ErrorsController, "setStatus", ["write", "read:logs"]],
  ["take an error (the answer has its stack traces)", ErrorsController, "acknowledge", ["write", "read:logs"]],
  ["give an error back (the answer has its stack traces)", ErrorsController, "unacknowledge", ["write", "read:logs"]],
  ["where errors come from", ErrorsController, "sources", ["read:logs"]],
  ["delete the examples one person left", ErrorsController, "forget", ["admin"]],
  ["stored logs (masked unless the token reads secrets)", ApplicationsController, "appLogHistory", ["read:logs"]],
  ["container logs (masked unless the token reads secrets)", ApplicationsController, "appLogs", ["read:logs"]],
  ["deployment list with its logs (masked unless the token reads secrets)", ApplicationsController, "deployments", ["read:logs"]],
  ["one deployment's log (masked unless the token reads secrets)", ApplicationsController, "deploymentDetail", ["read:logs"]],
  ["a kept source build log (masked unless the token reads secrets)", ApplicationsController, "archivedDeploymentLog", ["read:logs"]],
  ["live build logs stay raw-only", ApplicationsController, "streamLogs", ["read:secrets"]],
  ["what an AI analysis would send (always masked)", ApplicationsController, "analysisPreview", ["read:logs"]],
  ["AI analysis of a build log stays raw-only", ApplicationsController, "analyzeDeployment", ["write", "read:secrets"]],
  ["live container logs stay raw-only", ApplicationsController, "streamContainerLogs", ["read:secrets"]],
  ["follow a domain step by step (changes nothing)", DomainDiagnosisController, "diagnose", ["read"]],
  ["ask for a domain's certificate again", DomainDiagnosisController, "retry", ["write"]],
  ["start a test run of a profile", TestRunsController, "submit", ["tests"]],
  ["cancel a test run", TestRunsController, "cancel", ["tests"]],
  ["what a test run printed (masked)", TestRunsController, "results", ["read:logs"]],
  ["create a test profile (the command that runs on a server)", TestProfilesController, "create", ["deploy"]],
  ["change a test profile", TestProfilesController, "update", ["deploy"]],
  ["open a server to test runs", TestWorkersController, "save", ["admin"]],
  ["names, ages and last reads of a team's variables", RotationController, "list", ["read:secrets"]],
  ["the settings of a project as a file (with the texts of its apps)", ProjectExportController, "export", ["read:secrets"]],
  ["compare a project with a file", ProjectFileController, "plan", ["write", "read:secrets"]],
  ["bring a project to a file", ProjectFileController, "apply", ["write", "deploy", "read:secrets"]],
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

describe("the delete scope (T184): a narrow token for the resource deletes that opt in; every other delete still needs admin", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { DatabasesController } = require("../databases/databases.controller") as typeof import("../databases/databases.controller");
  const { BackupsController } = require("../backups/backups.controller") as typeof import("../backups/backups.controller");
  const { MonitorsController } = require("../monitors/monitors.controller") as typeof import("../monitors/monitors.controller");
  const { ScheduledTasksController } = require("../scheduled-tasks/scheduled-tasks.controller") as typeof import("../scheduled-tasks/scheduled-tasks.controller");
  /* eslint-enable @typescript-eslint/no-require-imports */
  const DELETES: Array<[string, { prototype: object }]> = [
    ["delete an app", ApplicationsController],
    ["delete a database", DatabasesController],
    ["delete a backup", BackupsController],
    ["delete a monitor", MonitorsController],
    ["delete a scheduled task", ScheduledTasksController],
  ];
  it.each(DELETES)("%s: a delete or admin token may, a write, deploy or read:secrets token may not", (_label, ctrl) => {
    const handler = (ctrl.prototype as Record<string, unknown>).remove as object;
    const need = Reflect.getMetadata(REQUIRE_SCOPES, handler) as Scope[];
    expect(need).toEqual(["delete"]);
    const ok = (granted: string[]) => need.every((s) => scopeSatisfies(granted, s));
    expect(ok(["read", "delete"])).toBe(true);
    expect(ok(["admin"])).toBe(true);
    expect(ok(["*"])).toBe(true);
    for (const weaker of [["read"], ["read", "write"], ["read", "deploy"], ["read", "read:secrets"], ["read", "write", "deploy", "read:logs"]]) expect(ok(weaker)).toBe(false);
  });

  it("no other route asks for delete: a route opts in on purpose and appears in this list (everything else keeps the admin default)", () => {
    const fs = jest.requireActual("node:fs") as typeof import("node:fs");
    const path = jest.requireActual("node:path") as typeof import("node:path");
    const root = path.join(__dirname, "..");
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".controller.ts")) {
          const n = (fs.readFileSync(p, "utf8").match(/@RequireScopes\("delete"\)/g) ?? []).length;
          if (n) found.push(`${path.relative(root, p)}:${n}`);
        }
      }
    };
    walk(root);
    expect(found.sort()).toEqual([
      "applications/applications.controller.ts:1",
      "backups/backups.controller.ts:1",
      "databases/databases.controller.ts:2", // delete, and reset (it erases the data)
      "monitors/monitors.controller.ts:1",
      "scheduled-tasks/scheduled-tasks.controller.ts:1",
    ]);
  });
});
