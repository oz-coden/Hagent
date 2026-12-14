import type { Evidence, Identity, Context } from "hargeness";
export type Adjustment = {
  op: string;
  id: string;
  actor: string;
  reason: string;
  previous: number;
  held: number;
  actual: number;
  atMs: number;
};
export type ChargeRecord = {
  cursor: number;
  id: string;
  run: string;
  period: string;
  state: "reserved" | "submitted" | "pending" | "finished" | "released";
  input: number | null;
  output: number | null;
  tokenHold: number;
  usageState: "pending" | "measured" | "released" | "linked";
  moneyState:
    | "pending"
    | "reported"
    | "estimated"
    | "adjusted"
    | "released"
    | "linked"
    | "unpriced";
  evidence: Evidence | null;
  provider: string | null;
  model: string | null;
  service: string | null;
  budgetGroup: string | null;
  pricing: "estimate" | "reported" | null;
  estimate: number | null;
  generation: string | null;
  linked: string | null;
  settled: string | null;
  createdMs: number | null;
  reserved: number | null;
  spent: number | null;
  adjustments: Adjustment[];
};
export type Prices = {
  monthlyMicros: number;
  runMicros: number;
  groupMicros?: number;
  rates: readonly {
    provider: string;
    model: string;
    inputPerK: number;
    outputPerK: number;
    requestMicros?: number;
    imageMicros?: number;
    settlement?: "estimate" | "reported";
    service?: string;
  }[];
};
export type PendingService = {
  ticket: string;
  service: string;
  run: string;
  atMs: number;
  held: number;
};
export type ServiceLimit = {
  service: string;
  minute: number;
  day: number;
  principalDay: number;
  scopeDay: number;
  taskDay: number;
  month: number;
  monthlyMicros: number;
  requestMicros: number;
  unitMicros: number;
  maxUnits: number;
};
export type MemoryPolicy = {
  limit?: number;
  // Trusted host callbacks. The application authenticates readers and verifies origin.
  sharedWriter?: (w: Identity) => boolean;
  publicOrigin?: (
    reader: Identity,
    author: string,
    origin: string,
    excerpt: string,
  ) => boolean;
};
export type MemorySource = {
  author: string;
  subject: string;
  origin: string;
  original: string;
  excerpt?: string;
  public: boolean;
};
export type MemoryNote = {
  id: string;
  version: number;
  text: string;
  shared: boolean;
  updatedMs: number;
};

export type Ledger = {
  report(
    w: Identity,
    filter?: {
      run?: string;
      pending?: boolean;
      before?: number;
      limit?: number;
    },
  ): ChargeRecord[];
  reconcile(w: Identity, id: string, e: Evidence): void;
  adjust(
    w: Identity,
    id: string,
    op: string,
    reason: string,
    actualMicros: number,
  ): void;
};
export type Memory = {
  issue(c: Context, source: MemorySource): object;
  remember(c: Context, handle: object, text: string, shared?: boolean): string;
  add(w: Identity, text: string, shared?: boolean): string;
  search(w: Identity, query: string, origin?: string): MemoryNote[];
  update(w: Identity, id: string, version: number, text: string): void;
  remove(w: Identity, id: string, version: number): void;
  forget(w: Identity): void;
  enabled(w: Identity): boolean;
  enable(w: Identity, flag: boolean): void;
  deletions(w: Identity): string[];
  restoreDeletions(w: Identity, ids: readonly string[]): void;
};
export type ServiceUsage = {
  service: string;
  calls: number;
  units: number;
  pending: number;
  month: number;
  limit: number;
  spent: number;
  reserved: number;
};
export type ServiceLedger = {
  report(w: Identity): ServiceUsage[];
  pending(w: Identity): PendingService[];
  resolve(
    w: Identity,
    ticket: string,
    actualMicros: number,
    proof: string,
  ): void;
};
