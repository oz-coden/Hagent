import type { ImageInput, Message, Status } from "@hagent/core";
import type { ChatSettings, Settings } from "@hagent/instructions";
import type { Summary, Turn as LogicalTurn } from "@hagent/turns";

export interface Artifact {
  id: string;
  name: string;
  data: string;
}
export interface Turn {
  speed?: { ms: number; chars: number; tokens?: number; fromRequest: boolean };
  reasoning?: string;
  text: string;
  tools: { name: string; input?: string; output?: string; skipped?: true }[];
}
type Limit = "deadline" | "requests" | "calls" | "timeout" | "output" | "resume";
export interface Task {
  limit?: Limit;
  resumeFrom?: string;
  withReasoning?: boolean;
  startedAt?: number;
  finishedAt?: number;
  prefix?: number;
  summaryRevision?: string;
  excluded?: boolean;
  once?: Settings;
  checkpoint?: LogicalTurn;
  images?: ImageInput[];
  additions?: string[];
  id: string;
  prompt: string;
  createdAt: number;
  status: Status | "queued" | "running" | "cancelling" | "interrupted";
  turns: Turn[];
  artifacts: Artifact[];
}
export interface Conversation {
  title?: string;
  summary?: Summary;
  autoCompact?: boolean;
  lastInput?: { model: string; tokens: number };
  reference?: string;
  source?: { id: string; kind: "branch" | "side"; taskId: string };
  chat?: ChatSettings;
  userId?: string;
  temporary?: boolean;
  format: 1;
  id: string;
  history: Message[];
  tasks: Task[];
}

// A stored user turn is complete only when it ends in a final assistant reply.
// Skip unanswered prompts and their tool messages together on restore.
export function completedHistory(history: Message[]) {
  const completed: Message[] = [];
  let start = 0;
  for (const [i, message] of history.entries()) {
    if (message.role === "user" && !message.additional) start = i;
    if (message.role === "assistant" && !message.calls?.length) {
      for (; start <= i; start++) completed.push(history[start]!);
    }
  }
  return completed;
}

export function validTitle(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() &&
    value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value);
}

export function visible(c: Conversation) {
  return {
    id: c.id,
    ...(c.title && { title: c.title }),
    ...(c.source && { source: c.source }),
    ...(c.chat && { chat: c.chat }),
    temporary: !!c.temporary,
    tasks: c.tasks.map(
      ({
        artifacts,
        checkpoint,
        images,
        once,
        prefix,
        summaryRevision,
        ...task
      }) => ({
        ...task,
        artifacts: artifacts.map(({ id, name, data }) => ({
          id,
          name,
          size: Buffer.byteLength(data, "base64"),
        })),
      }),
    ),
  };
}

export function editHistory(c: Conversation, action: unknown, taskId: unknown) {
  const completed = c.tasks.filter(
    (t) => !t.excluded && t.status === "completed",
  );
  const index = completed.findIndex((t) => t.id === taskId);
  if (action !== "clear" && index < 0) return;
  const count = action === "clear" ? 0 : index + 1;
  // Commit boundaries include every tool pair and continuation of a single task.
  const ends: number[] = [];
  for (const [i, m] of c.history.entries()) {
    if (m.role !== "assistant" || m.calls?.length) continue;
    const next = c.history[i + 1];
    if (next?.role !== "user" || !next.additional) ends.push(i + 1);
  }
  if (count && ends.length !== completed.length) return;
  const history = c.history.slice(0, count ? ends[count - 1] : 0);
  const retained = new Set(completed.slice(0, count));
  let next: Conversation;
  if (action === "clear" || action === "rewind") {
    next = {
      ...c,
      history,
      tasks: c.tasks.map((t) =>
        retained.has(t) ? t : { ...t, excluded: true },
      ),
    };
  } else if (action === "branch" || action === "side") {
    next = structuredClone({
      ...c,
      id: crypto.randomUUID(),
      history,
      source: { id: c.id, kind: action, taskId: completed[index]!.id },
      temporary: !!c.temporary || action === "side",
      tasks: completed
        .slice(0, count)
        .map((t) => ({ ...t, id: crypto.randomUUID(), artifacts: [] })),
    });
  } else return;
  if (action === "branch" || action === "side") delete next.title;
  if (next.summary && next.summary.end > history.length)
    delete next.summary;
  delete next.lastInput;
  delete next.reference;
  return next;
}
