import { REQUIRE_SCOPES } from "../api-tokens/require-scopes.decorator";
import { ServerOpsController } from "./server-ops.controller";

describe("ServerOpsController log drain lists", () => {
  it.each(["listLogDrains", "listAppLogDrains"] as const)("%s needs the secret-reading scope of an API token", (handler) => {
    expect(Reflect.getMetadata(REQUIRE_SCOPES, ServerOpsController.prototype[handler])).toEqual(["read:secrets"]);
  });
});

describe("ServerOpsController post-quantum SSH", () => {
  it.each(["sshKexRead", "sshKexTrial", "sshKexKeep", "sshKexUndo", "cryptoInventoryRead"] as const)("%s needs the deploy scope of an API token", (handler) => {
    expect(Reflect.getMetadata(REQUIRE_SCOPES, ServerOpsController.prototype[handler])).toEqual(["deploy"]);
  });
});
