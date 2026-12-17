export type Outcome = "success" | "failure" | "cancelled" | "unknown";
export type Timing = "accepted" | "started" | "completed";
export interface Rate {
  kind: "fixed" | "sliding" | "bucket" | "custom";
  limit: number;
  /** Window length or time to refill the bucket by 'refill' units. */
  periodMs: number;
  offsetMs?: number;
  refill?: number;
  charge?: Timing | ((job: Job) => Timing);
  refund?: Partial<Record<Exclude<Outcome, "success">, boolean>>;
  check?: (input: {
    job: Job;
    now: number;
    used: number;
    limit: number;
    cost: number;
    history: readonly Charge[];
  }) => { allowed: boolean; retryAt?: number };
}
export interface Rule {
  concurrent?: number;
  reserved?: Record<string, number>;
  lend?: boolean;
  rate?: Rate;
}
export interface Cost {
  key: string;
  cost: number;
}
export interface Charge {
  id: string;
  at: number;
  cost: number;
}
export interface Job {
  id: string;
  group: string;
  lane: string;
  priority: number;
  created: number;
  keys: Cost[];
}
export interface Block {
  key: string;
  reason:
    | "rate"
    | "concurrency"
    | "reserved"
    | "paused"
    | "queue"
    | "timeout"
    | "cancelled"
    | "expired";
  used?: number;
  limit?: number;
  remaining?: number;
  retryAt?: number;
  retryAfterMs?: number;
}
export type Wait = "reject" | "queue" | number;
export interface Request {
  keys: readonly (string | Cost)[];
  group?: string;
  lane?: string;
  priority?: number;
  signal?: AbortSignal;
  wait?: Wait | ((blocks: readonly Block[]) => Wait);
}
export type Change = {
  kind:
    | "queued"
    | "started"
    | "finished"
    | "cancelled"
    | "expired"
    | "rejected"
    | "timeout"
    | "position";
  id: string;
  position?: number;
  waitMs?: number;
  outcome?: Outcome;
  blocks?: Block[];
};
export type Rules = Record<string, Rule> | ((key: string) => Rule | undefined);
export interface Settings {
  rules?: Rules;
  store?: Store;
  order?:
    | "fifo"
    | "priority"
    | "fair"
    | ((jobs: readonly Job[], now: number) => string);
  agingMs?: number;
  maxQueue?: number;
  maxPerGroup?: number;
  pollMs?: number;
  leaseMs?: number;
  expired?: "hold" | "release";
  clock?: () => number;
  classify?: (error: unknown, job: Job) => Outcome;
}
export interface Ticket extends Job {
  lease: number;
  deadline?: number;
  started?: number;
  held?: boolean;
  charges: { key: string; timing: Timing; generation: number }[];
}
export interface Counter {
  key: string;
  history: Charge[];
  debt: number;
  stamp: number;
  generation: number;
  concurrent?: number;
  limit?: number;
}
export interface State {
  paused: boolean;
  waiting: Ticket[];
  running: Ticket[];
  counters: Counter[];
  recent: string[];
  stats: {
    starts: number;
    blocked: number;
    rejected: number;
    cancelled: number;
    expired: number;
    timedOut: number;
    waitMs: number;
    maxWaitMs: number;
  };
}
export interface Store {
  /** Commit the synchronous edit atomically before returning. Roll back on throw. */
  transaction<T>(edit: (state: State) => T): T | Promise<T>;
}
