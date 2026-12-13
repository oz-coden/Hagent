import {
  createAgent,
  type Accounting,
  type Admission,
  type Definition,
  type Handle,
  type Identity,
  type Journal,
  type RecordSink,
  type Result,
} from "hargeness";

export type StoredRun = {
  intent: string;
  run: string;
  status: Result["kind"] | "accepted" | "running" | "interrupted";
  text: string;
  patchAvailable: boolean;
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
  recent(
    who: Identity,
  ): Promise<Pick<StoredRun, "intent" | "status" | "run">[]>;
  patch(who: Identity, run: string): Promise<string>;
  report(who: Identity): Promise<UsageReport>;
  archive(who: Identity, result: Result, patch: string): Promise<void>;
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
    records: store.records,
    accounting: store.accounting,
  });
  if (
    core.issues.length ||
    !store.journal.durable ||
    !definition.authorize ||
    !definition.tools?.length
  )
    throw Error("Development tools unavailable");
  const live = new Set<Promise<Result>>();
  return {
    issues: core.issues,
    run(request: Parameters<typeof core.run>[0]): Handle {
      const who = request.identity;
      if (!who || !request.intent || live.size)
        throw Error("Busy or missing identity");
      const owner = { ...who };
      const h = core.run(request);
      const result = h.result
        .then(async (r): Promise<Result> => {
          try {
            const patch = await workspace.finish(r.run);
            if (!(await h.admitted)) return r;
            await store.archive(owner, r, patch);
            return r;
          } catch {
            return {
              kind: "pending",
              code: "archive",
              run: r.run,
              attempts: r.attempts,
              operations: r.operations,
            };
          }
        })
        .finally(() => live.delete(result));
      live.add(result);
      return { ...h, result };
    },
    async close() {
      await core.close();
      await Promise.allSettled([...live]);
    },
  };
}
