import type { Agent, Approve, Identity, Result } from "hargeness";
export type Submission = { intent: string; text: string };
export type Decision = { challenge: string; choice: "approve" | "deny" };
export type RunView = {
  run: string;
  status: "accepted" | "running" | "interrupted" | Result["kind"];
};
export type HistoryItem = RunView & {
  intent: string;
  acceptedMs: number | null;
  code: string | null;
  patchAvailable: boolean;
  completedOps: number;
  otherOps: number;
};
type Archive = HistoryItem & {
  text: string;
  operations: string[];
  commands?: { command: string; exit: number; output: string }[];
};
export type Development = {
  mode: "development";
  lookup(who: Identity, intent: string): Promise<Archive | null>;
  recent(who: Identity): Promise<HistoryItem[]>;
  patch(who: Identity, run: string): Promise<string>;
  report(who: Identity): Promise<{
    remaining: number;
    limit: number;
    pending: number;
    input: number;
    output: number;
    held: number;
    attempts: number;
  }>;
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
    o: { agent: Agent; session: string } & ({ mode: "preview" } | Development),
  ): Promise<void>;
  close(): Promise<void>;
};
