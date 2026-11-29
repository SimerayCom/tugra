import { Inject, Injectable, Optional } from "@nestjs/common";
import type { GateCheck } from "../../core/dto";
import { RunLeaseLostError, type StepContext } from "../../core/run-contract";
import { DATA_PORT, SOURCE_API_PORT, SOURCE_HOST_PORT, type DataPort, type SourceApiPort, type SourceHostPort } from "./data-contract";
import { WRITER_CODES, afterCopyChecks, readFrozenWriters, recordAfterCopy, writerChecks } from "./writer-check";

/**
 * R28 for the steps after VERIFY: CUTOVER re-reads the writers the freeze stopped right before it commits (VERIFY's read can be
 * minutes old by then). A writer running now blocks; one that ran after the final copy blocks for good (its writes are not in the
 * target). An unreadable snapshot is `unknown`, never a pass.
 */
@Injectable()
export class FrozenWriterGuard {
  constructor(
    @Inject(DATA_PORT) private readonly data: DataPort,
    @Optional() @Inject(SOURCE_API_PORT) private readonly api?: SourceApiPort,
    @Optional() @Inject(SOURCE_HOST_PORT) private readonly host?: SourceHostPort,
  ) {}

  async checks(ctx: StepContext): Promise<GateCheck[]> {
    if (!ctx.run.opId) return [];
    let snap;
    try {
      snap = await this.data.snapshot(ctx.run);
    } catch (e) {
      if (e instanceof RunLeaseLostError) throw e;
      return [...afterCopyChecks(await recordAfterCopy(ctx, null)), { id: "writers-stopped", status: "unknown", code: WRITER_CODES.unreadable, evidence: "hub-verified" }];
    }
    const writers = await readFrozenWriters(ctx, snap, { api: this.api, host: this.host });
    return [...writerChecks(writers), ...afterCopyChecks(await recordAfterCopy(ctx, writers))];
  }
}
