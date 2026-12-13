import type { Agent, Approve, Identity, Result } from "hargeness";
export type Submission = { intent: string; text: string };
export type Decision = { challenge: string; choice: "approve" | "deny" };
export type RunView = {
  run: string;
  status: "accepted" | "running" | "interrupted" | Result["kind"];
};
export type WebOptions = {
  origin: string;
  notice?: string;
  authenticate: (session: string) => Promise<Identity | null>;
  allowed: (
    who: Identity,
    action: "submit" | "view" | "cancel" | "approve" | "patch",
    intent: string,
  ) => Promise<boolean>;
};
export type WebServer = {
  readonly approve: Approve;
  start(
    o: { agent: Agent; session: string } & { mode: "preview" },
  ): Promise<void>;
  close(): Promise<void>;
};
