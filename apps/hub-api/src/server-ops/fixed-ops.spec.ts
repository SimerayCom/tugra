import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXED_OPS, fixedOpScripts, sendFixed } from "./fixed-ops";
import { shortSha } from "./patch-apply-op";
import { wrapHostExec } from "./patch-script";
import { buildRebootPreflightScript, buildRebootStartScript } from "./reboot-script";

describe("fixed operations: read-only scripts the agent carries as the hub makes them", () => {
  it("the agent's embedded copy is exactly what the builders make now (regenerate it when a builder changes)", () => {
    const file = JSON.parse(readFileSync(join(__dirname, "..", "..", "..", "..", "agent", "internal", "opcatalog", "scripts", "fixed.json"), "utf8"));
    expect(file).toEqual(fixedOpScripts());
  });

  it("goes by name only to an agent that carries this exact version; any other gets the signed script, with the same capability", async () => {
    const script = FIXED_OPS["reboot.state"].build();
    const mk = (features: string[]) => {
      const sendOp = jest.fn().mockResolvedValue({ exitCode: 0, output: "op" });
      const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "cmd" });
      const ws = { supportsOp: (_s: string, op: string) => op === "reboot.state", agentSupports: (_s: string, f: string) => features.includes(f), sendOp, sendCommand };
      return { ws, sendOp, sendCommand };
    };
    const current = mk([`opv:reboot.state:${shortSha(script)}`]);
    expect((await sendFixed(current.ws, "s1", "reboot.state", 1000)).output).toBe("op");
    expect(current.sendOp).toHaveBeenCalledWith("s1", "reboot.state", {}, "patch", 1000);
    const old = mk(["opv:reboot.state:000000000000"]);
    expect((await sendFixed(old.ws, "s1", "reboot.state", 1000)).output).toBe("cmd");
    expect(old.sendCommand).toHaveBeenCalledWith("s1", script, "patch", 1000);
    expect(old.sendOp).not.toHaveBeenCalled();
  });

  it("the reboot and the running-services read go to the host exactly as they did before they had a name", () => {
    const entered = (op: keyof typeof FIXED_OPS) => FIXED_OPS[op].build();
    expect(entered("reboot.start")).toBe(wrapHostExec(buildRebootStartScript({ delaySec: 15 }), { deadlineSec: 40, killSec: 5 }));
    expect(entered("reboot.preflight")).toBe(wrapHostExec(buildRebootPreflightScript(), { deadlineSec: 40, killSec: 5 }));
    expect(entered("patch.running-services")).toBe(
      wrapHostExec("systemctl list-units --type=service --state=running --no-legend --plain 2>/dev/null | awk '{print $1}'", { deadlineSec: 100, killSec: 5 }),
    );
    expect(entered("container.list")).toBe("docker ps -a --format '{{.Names}}\\t{{.State}}'");
  });
});
