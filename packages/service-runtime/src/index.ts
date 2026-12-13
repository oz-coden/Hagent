import {
  createAgent,
  type Accounting,
  type Admission,
  type Definition,
  type Event,
  type FinalRecord,
  type Handle,
  type Identity,
  type Journal,
  type RecordSink,
  type Result,
} from "hargeness";

export type RunSummary = {
  intent: string;
  run: string;
  status: Result["kind"] | "accepted" | "running" | "interrupted";
  acceptedMs: number | null;
  code: string | null;
  patchAvailable: boolean;
  completedOps: number;
  otherOps: number;
};
export type StoredRun = RunSummary & {
  text: string;
  commands?: { command: string; exit: number; output: string }[];
  operations: string[];
};
export type UsageReport = {
  attempts: number;
  input: number;
  output: number;
  held: number;
  pending: number;
  remaining: number;
  limit: number;
};
export type Store = {
  admission: Admission;
  journal: Journal;
  records: RecordSink;
  accounting: Accounting;
  lookup(who: Identity, intent: string): Promise<StoredRun | null>;
  recent(who: Identity): Promise<RunSummary[]>;
  patch(who: Identity, run: string): Promise<string>;
  report(who: Identity): Promise<UsageReport>;
  archive(
    who: Identity,
    result: FinalRecord,
    patch: string,
    event: Event,
  ): Promise<void>;
  close(): Promise<void>;
};

// Only the host owns the workspace and the store. A finished handle publishes
// its result after the corresponding artifact is available for retrieval.
export function developmentAgent(
  store: Store,
  definition: Definition,
  workspace: {
    finish(run: string): Promise<string>;
  },
) {
  const core = createAgent({
    ...definition,
    admission: store.admission,
    journal: store.journal,
    records: {
      ...store.records,
      async finalize(event, result, owner, signal) {
        const patch = await workspace.finish(result.run);
        signal.throwIfAborted();
        try {
          await store.archive(owner, result, patch, event);
        } catch (error) {
          // A lost acknowledgement may follow a successful transaction.
          const saved = await store.lookup(owner, owner.intent);
          if (
            saved?.run !== result.run ||
            saved.status !== result.kind ||
            saved.code !== ("code" in result ? result.code : null) ||
            saved.text !==
              ("text" in result ? result.text.slice(0, 100000) : "") ||
            saved.patchAvailable !== (result.kind === "done" && !!patch)
          )
            throw error;
        }
      },
    },
    accounting: store.accounting,
  });
  if (
    core.issues.length ||
    !store.journal.durable ||
    !definition.authorize ||
    !definition.tools?.length
  )
    throw Error("Development tools unavailable");
  let busy = false;
  return {
    issues: core.issues,
    run(request: Parameters<typeof core.run>[0]): Handle {
      if (!request.identity || !request.intent || busy)
        throw Error("Busy or missing identity");
      const h = core.run(request);
      busy = true;
      return {
        ...h,
        result: h.result.finally(() => {
          busy = false;
        }),
      };
    },
    close: core.close,
  };
}
