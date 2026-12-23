/** A step's own record, read through the engine's context: two writes in one pass both stay (here two object migrations started in one act). */
import { RunWorld } from "../../core/testing/run-world";
import { takeObjectStart } from "./handler-util";

it("two object starts in one pass both count", async () => {
  const w = new RunWorld();
  const id = await w.create();
  const bootId = (w.engine as unknown as { bootId: string }).bootId;
  w.store.runs.get(id)!.ownerId = bootId;
  const run = (await w.store.get(id))!;
  const rows = await w.store.steps(id);
  const ctx = w.engine.makeCtx(run, rows.find((r) => r.key === "DATA_SEED")!, rows, "tick", new AbortController().signal, null, false);
  await takeObjectStart(ctx, "obj-a");
  await takeObjectStart(ctx, "obj-b");
  expect(w.store.step(id, "DATA_SEED").compensation).toEqual({ objStarts: { "obj-a": 1, "obj-b": 1 } });
  expect(ctx.stepState("DATA_SEED").compensation).toEqual({ objStarts: { "obj-a": 1, "obj-b": 1 } });
});
