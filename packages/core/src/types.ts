export type Json = string | number | boolean | null | readonly Json[] | Obj;
export type Obj = { readonly [key: string]: Json };
export type Identity = { principal: string; scope: string; audience: string };
export type Context = Identity & {
  run: string;
  intent: string;
  receivedMs: number;
  signal: AbortSignal;
  deadlineMs: number;
  budgetGroup: string;
  task?: string;
};
export type Asset = {
  kind: "image" | "file";
  ref: string;
  mime: string;
  bytes: number;
  digest: string;
};
export type Text = { kind: "text"; text: string };
export type Block =
  Text | Asset | { kind: "reference"; source: string; text: string };
export type Call = { id: string; name: string; argumentsJson: string };
export type Message =
  | { role: "user"; content: readonly Block[] }
  | { role: "assistant"; content: readonly Block[]; calls: readonly Call[] }
  | {
      role: "tool";
      id: string;
      body: string;
      status: Outcome["kind"] | "withheld";
    };
export type Choice = "none" | "auto" | "required" | { name: string };
export type Descriptor = { name: string; description: string; input: Obj };
export type Features = {
  inputs: readonly Block["kind"][];
  tools: boolean;
  multiple: boolean;
  stream: boolean;
  choice: readonly ("auto" | "required" | "named" | "none")[];
  retention: readonly string[];
  continuation: "replay" | "opaque" | "remote";
  options: readonly string[];
};
export type Usage = {
  input: number | null;
  output: number | null;
  cached: number | null;
  reasoning: number | null;
  cost: { currency: string; amount: string } | null;
  details?: Obj;
};
export type Evidence = {
  conflict?: string;
  generation?: string;
  actualModel?: string;
  supplier?: string;
  usage?: Usage;
  charge: "none" | "possible" | "reported";
  proof?: string;
};
export type Continuation = { expiresMs: number; handle: unknown };
export type ModelInput = {
  run: string;
  attempt: string;
  model: string;
  instructions: string;
  messages: readonly Message[];
  tools: readonly Descriptor[];
  choice: Choice;
  maxOutput: number;
  retention: readonly string[];
  prior?: Continuation;
  options?: Obj;
  stream: boolean;
};
export type Reply =
  | {
      kind: "turn";
      content: readonly Block[];
      calls: readonly [Call, ...Call[]];
      finish: "calls";
      next?: Continuation;
      evidence: Evidence;
    }
  | {
      kind: "turn";
      content: readonly Block[];
      calls: readonly [];
      finish: "stop" | "length";
      evidence: Evidence;
    }
  | {
      kind: "error";
      code:
        | "auth"
        | "policy"
        | "unsupported"
        | "rate"
        | "transient"
        | "invalid"
        | "aborted"
        | "unavailable";
      retryAfterMs?: number;
      evidence: Evidence;
    };
export type ModelIO = {
  signal: AbortSignal;
  observe: (e: Evidence) => Promise<void>;
  delta: (text: string) => void;
};
export interface Provider {
  readonly id: string;
  features(model: string): Features;
  request(input: ModelInput, io: ModelIO): Promise<Reply>;
  dispose?(state: Continuation): void;
}
export type Route = { provider: Provider; model: string; options?: Obj };
export type Permission = "allow" | "deny" | "unavailable";
export type Plan = Readonly<{
  tool: string;
  version: string;
  normalized: Obj;
  /** Short non-sensitive operation label for manual reconciliation. */
  label?: string;
  resource: string;
  family: string;
  effect: Effect;
}>;
export type Authorize = (
  p: Plan,
  c: Context,
  stage: "select" | "prepare" | "commit" | "reveal",
) => Promise<Permission>;
export type Effect = "pure" | "read" | "external" | "write" | "execute";
export type Outcome =
  | { kind: "ok"; value: Obj; receipt?: string }
  | {
      kind: "unstarted";
      code:
        "denied" | "invalid" | "temporary" | "cancelled" | "limit" | "closed";
    }
  | { kind: "failed"; code: string; noEffectProof: string; value?: Obj }
  | { kind: "unknown"; operation: string };
export type External = {
  take(service: string, c: Context, minimumUnits?: number): Promise<string>;
  finish(
    ticket: string,
    status: "ok" | "failed" | "interrupted",
    units: number | null,
  ): Promise<void>;
};
export type Approval = Readonly<
  Identity & {
    run: string;
    intent: string;
    operation: string;
    plan: Plan;
    planDigest: string;
    revision: string;
    expiresMs: number;
  }
>;
export type Approve = (a: Approval, signal: AbortSignal) => Promise<Permission>;
export type ToolIssue = {
  index: number;
  name?: string;
  code: "invalid" | "duplicate" | "missing_dependency" | "unsupported";
};
export type ToolValue = { value: Obj; units?: number };
export type EffectIO = Readonly<
  Context & { operation: string; recheck: () => Promise<void> }
>;
interface CommonTool extends Descriptor {
  readonly version: string;
  readonly output: Obj;
  readonly timeoutMs?: number;
}
export type LocalTool = CommonTool & {
  readonly effect: "pure" | "read";
  invoke(input: Obj, c: Context): Promise<ToolValue>;
  perform?: never;
};
export type EffectTool = CommonTool &
  (
    | { readonly effect: "external"; readonly service: string }
    | { readonly effect: "write" | "execute"; readonly service?: string }
  ) & {
    /** Lower bound for the service reservation, independent of final usage. */
    readonly minimumUnits?: number;
    /** For digest-guarded edits, a distinct validated call is a new operation. */
    readonly operationKey?: "call";
    readonly approval: "interactive" | "policy";
    plan(
      input: Obj,
      c: Context,
    ): Promise<Pick<Plan, "normalized" | "resource" | "family" | "label">>;
    perform(
      plan: Plan,
      io: EffectIO,
    ): Promise<ToolValue & { receipt: string; refusal?: string }>;
    invoke?: never;
  };
export type Tool = LocalTool | EffectTool;
export type Claim = {
  label?: string;
  key: string;
  family: string;
  resource: string;
  intent: string;
  fingerprint: string;
  planDigest: string;
  run: string;
};
export type Ticket = { key: string; fence: string };
export interface Journal {
  readonly durable: boolean;
  closeFamily(family: string, intent: string, reason: string): Promise<void>;
  claim(
    x: Claim,
  ): Promise<
    | { kind: "owner"; ticket: Ticket }
    | { kind: "blocked" }
    | { kind: "cached"; result: Outcome }
  >;
  start(t: Ticket): Promise<void | "rejected">;
  finish(t: Ticket, result: Outcome, closeFamily: boolean): Promise<void>;
  resolve(
    key: string,
    actor: string,
    proof: string,
    outcome: Extract<Outcome, { kind: "ok" | "failed" }>,
  ): Promise<void>;
  recover(): Promise<void>;
}
export type Attempt = {
  id: string;
  provider: string;
  model: string;
  run: string;
  identity: Identity;
  budgetGroup: string;
  task?: string;
  inputBytes: number;
  messageCount: number;
  images: number;
  maxOutput: number;
};
export interface Accounting {
  reserve(a: Attempt): Promise<void>;
  submit(id: string): Promise<void>;
  observe(id: string, e: Evidence): Promise<void>;
  finish(id: string, e: Evidence): Promise<void>;
}
export type Event = {
  run: string;
  seq: number;
  type: "queued" | "started" | "attempt" | "tool" | "settling" | "terminal";
  status?: Outcome["kind"] | Result["kind"];
};
export type FinalRecord = { run: string } & (
  | { kind: "done" | "limited"; text: string }
  | { kind: "failed" | "cancelled" | "timeout" | "pending"; code: string }
);
export type TerminalSink = {
  /** Resolve only after the event and its artifacts commit together. */
  commit(
    event: Event,
    result: FinalRecord,
    owner: Identity & { intent: string },
    signal: AbortSignal,
  ): Promise<void>;
  /** On rejection or timeout, synchronously confirm this exact commit or
   * fence late writes and expose pending/archive on all read paths. */
  reconcile(
    event: Event,
    result: FinalRecord,
    owner: Identity & { intent: string },
  ): "committed" | "pending";
};
export type RecordSink = {
  /** Replaces append for terminal events, including failure handling. */
  terminal?: TerminalSink;
  usage?(run: string, id: string, route: string, e: Evidence): Promise<void>;
  append(
    e: Event,
    metadata?: Identity & { intent: string; budgetGroup: string },
  ): Promise<void>;
};
export type Summary = {
  run: string;
  attempts: readonly { id: string; route: string; evidence: Evidence }[];
  operations: readonly { id: string; status: Outcome["kind"] }[];
};
export type Result = Summary &
  (
    | {
        kind: "done" | "limited";
        text: string;
        assets: readonly Asset[];
        history: readonly Message[];
      }
    | { kind: "failed" | "cancelled" | "timeout" | "pending"; code: string }
  );
export type Handle = {
  /** Resolves after the admission hook succeeds, or false on rejection. */
  admitted?: Promise<boolean>;
  id: string;
  result: Promise<Result>;
  cancel(): void;
  on(f: (e: Event) => void): () => void;
};
export type Limits = {
  queueMs: number | null;
  runMs: number;
  requestMs: number;
  toolMs: number;
  approvalMs: number;
  attempts: number;
  rounds: number;
  calls: number;
  batch: number;
  parallel: number;
  resultUnits: number;
  itemUnits: number;
  maxOutput: number;
};
export type Request = {
  pureOnly?: boolean;
  input: string | readonly Block[];
  identity?: Identity;
  receivedMs?: number;
  session?: string;
  intent?: string;
  budgetGroup?: string;
  task?: string;
  history?: readonly Message[];
  /** Recheck permission to send the supplied history before each model request. */
  authorizeHistory?: () => Promise<boolean>;
  signal?: AbortSignal;
  deadlineMs?: number;
  lane?: string;
  background?: boolean;
  choice?: Choice;
  visible?: readonly string[];
  ephemeral?: boolean;
  waitUntilMs?: number;
  onEvent?: (e: Event) => void;
  onText?: (text: string) => void;
};
export type Agent = {
  readonly issues: readonly ToolIssue[];
  run(request: Request): Handle;
};
export interface Admission {
  admit(
    who: Identity,
    intent: string,
    background: boolean,
    fingerprint: string,
    run: string,
  ): Promise<void>;
}
export type Resources = {
  journal?: Journal;
  admission?: Admission;
  accounting?: Accounting;
  external?: External;
  records?: RecordSink;
};
export type Definition = Route & {
  instructions?: string;
  tools?: readonly Tool[];
  authorize?: Authorize;
  approve?: Approve;
  policyRevision?: (c: Context) => Promise<string>;
  fallback?: readonly Route[];
  retention?: readonly string[];
  prepare?: (r: Request, c: Context) => Promise<readonly Block[]>;
  retries?: number;
  limits?: Partial<Limits>;
};
export type Runtime = { agent(d: Definition): Agent; close(): Promise<void> };
