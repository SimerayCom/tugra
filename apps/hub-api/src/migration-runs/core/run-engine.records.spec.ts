/** What a step records while it observes must still be there once its act has recorded something of its own. */
import type { GateResult } from "./dto";
import { STEP_KEYS, makeGate, type ActResult, type Observation, type StepContext } from "./run-contract";
import { usePrismaStore } from "./testing/prisma-over-memory";
import { RunWorld, StubStep } from "./testing/run-world";

/** Pins a value the first time it looks at the world, then counts its tries: the first one is not enough. */
class PinningStep extends StubStep {
  world = "approved";
  tries = 0;
  override async observe(ctx?: StepContext): Promise<Observation & { done: boolean }> {
    if (ctx && !ctx.step.compensation?.pin) await ctx.recordCompensation({ pin: this.world });
    if (ctx) await ctx.recordCompensation({ looked: this.tries });
    return { done: this.tries > 1 };
  }
  override async act(ctx: StepContext): Promise<ActResult> {
    this.tries += 1;
    await ctx.recordCompensation({ tries: this.tries });
    return this.tries > 1 ? { outcome: "done" } : { outcome: "continue", pollAfterMs: 1_000 };
  }
  override postGate(ctx: StepContext, obs: Observation & { done: boolean }): GateResult {
    return makeGate(obs.done && ctx.step.compensation?.tries === this.tries && ctx.step.compensation.looked === this.tries ? [] : [{ id: "pending", status: "fail", code: "stub.pending" }]);
  }
}

describe.each(["memory", "prisma"])("a step's own records, %s store", (store) => {
  it("an act never drops what the same pass observed, so a later pass does not pin a changed world", async () => {
    const w = new RunWorld({ stubKeys: STEP_KEYS.filter((k) => !["DATA_SEED", "PREFLIGHT", "IMPORT", "REMAP_ENV", "DEPLOY_DARK"].includes(k)) });
    const step = new PinningStep("DATA_SEED", w);
    w.registry.register(step);
    if (store === "prisma") usePrismaStore(w);
    const act = step.act.bind(step);
    step.act = async (ctx) => {
      const r = await act(ctx);
      step.world = "changed";
      return r;
    };
    const id = await w.create();
    await w.start(id);
    await w.settle(id);
    expect(w.store.step(id, "DATA_SEED")).toMatchObject({ status: "PASSED", lastError: null, compensation: { pin: "approved", tries: 2 } });
  });
});
