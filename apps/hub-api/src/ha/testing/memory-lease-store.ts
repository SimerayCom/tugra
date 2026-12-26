import type { ClaimResult, LeaseStore } from "../hub-lease";

/** Test-only: the lease row of hub-lease.store.ts in memory, with Date.now() (jest's fake clock) as the database's clock. */
export class MemoryLeaseStore implements LeaseStore {
  row: { holder: string; address: string; epoch: number; expiresAt: number } | null = null;

  async claim(me: { holder: string; address: string }, ttlMs: number): Promise<ClaimResult> {
    if (this.row && this.row.expiresAt > Date.now() && this.row.holder !== me.holder) {
      return { won: false, leader: { holder: this.row.holder, address: this.row.address, epoch: this.row.epoch } };
    }
    const again = this.row !== null && this.row.holder === me.holder && this.row.expiresAt > Date.now();
    this.row = { ...me, epoch: (this.row?.epoch ?? 0) + (again ? 0 : 1), expiresAt: Date.now() + ttlMs };
    return { won: true, epoch: this.row.epoch };
  }

  async renew(me: { holder: string; epoch: number }, ttlMs: number): Promise<boolean> {
    if (!this.row || this.row.holder !== me.holder || this.row.epoch !== me.epoch || this.row.expiresAt <= Date.now()) return false;
    this.row.expiresAt = Date.now() + ttlMs;
    return true;
  }

  async release(me: { holder: string; epoch: number }): Promise<void> {
    if (this.row && this.row.holder === me.holder && this.row.epoch === me.epoch) this.row.expiresAt = Date.now();
  }
}

/** One copy's own line to the shared row, which can be cut without the other copies noticing. */
export class LeaseLine implements LeaseStore {
  cut = false;
  closed = false;
  constructor(private readonly shared: MemoryLeaseStore) {}

  private up<T>(fn: () => Promise<T>): Promise<T> {
    return this.cut ? Promise.reject(new Error("connection refused")) : fn();
  }
  claim(...a: Parameters<LeaseStore["claim"]>) {
    return this.up(() => this.shared.claim(...a));
  }
  renew(...a: Parameters<LeaseStore["renew"]>) {
    return this.up(() => this.shared.renew(...a));
  }
  release(...a: Parameters<LeaseStore["release"]>) {
    return this.up(() => this.shared.release(...a));
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}
