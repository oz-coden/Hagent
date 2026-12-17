export type Status =
  | "pending"
  | "sending"
  | "accepted"
  | "delivered"
  | "failed"
  | "unknown"
  | "cancelled"
  | "expired"
  | "blocked";
export type Mode =
  "at-most-once" | "at-least-once" | "idempotent" | "manual" | "custom";
export interface Policy {
  mode?: Mode;
  maxRetries?: number;
  delayMs?: number;
  factor?: number;
  jitterMs?: number;
  completeOn?: "accepted" | "delivered";
  denied?: "block" | "cancel" | "defer";
}
export interface Destination {
  target: string;
  adapter: string;
  policy?: Policy;
}
export interface Envelope {
  id: string;
  owner: string;
  /** Reference to immutable content held by the host. */
  contentId: string;
  at: number;
  expiresAt?: number;
  destinations: readonly Destination[];
  success?: "all" | "any" | "custom" | { required: readonly string[] };
}
export interface Operator {
  changeId: string;
  actor: string;
  reason: string;
}
export interface Event extends Operator {
  id: string;
  target: string;
  at: number;
  before: Status;
  after: Status;
  action:
    | "claim"
    | "result"
    | "deny"
    | "expire"
    | "cancel"
    | "retry"
    | "resolve"
    | "interrupt";
  automatic: boolean;
  attempt: number;
}
export interface Recipient extends Destination {
  status: Status;
  key: string;
  attempts: number;
  updated: number;
  next?: number;
  receipt?: string;
  quarantined: boolean;
  revision: number;
}
export interface Item {
  envelope: Envelope;
  recipients: Recipient[];
  history: Event[];
  changes: string[];
}
export interface State {
  paused: boolean;
  items: Item[];
}
export interface Store {
  transaction<T>(edit: (s: State) => T): T;
}
export interface Context {
  id: string;
  owner: string;
  contentId: string;
  target: string;
  adapter: string;
  attempt: number;
  idempotencyKey: string;
}
export type Result =
  | { status: "accepted" | "delivered"; receipt?: string }
  | {
      status: "failed" | "unknown";
      retryAfterMs?: number;
      retryable?: boolean;
    };
export interface Adapter {
  idempotent?: boolean;
  send(context: Context, signal: AbortSignal): Promise<Result> | Result;
}
export interface Options {
  store?: Store;
  clock?: () => number;
  random?: () => number;
  adapters: Record<string, Adapter>;
  authorize: (ctx: Context, signal: AbortSignal) => boolean | Promise<boolean>;
  /** Apply admission limits before the final permission check. */
  around?: (
    ctx: Context,
    signal: AbortSignal,
    start: (signal: AbortSignal) => Promise<void>,
  ) => Promise<void>;
  retry?: (ctx: Context, result: Result) => boolean;
  success?: (item: Item) => boolean;
  manage?: (
    op: Operator,
    action: Event["action"],
    id: string,
    target: string,
  ) => boolean;
  audit?: (event: Event) => unknown;
}
