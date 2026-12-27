import type { Message, Tool } from "@hagent/core";

export interface Summary {
  end: number;
  text: string;
  revision: string;
}
export interface ContextPolicy {
  /** Change when the model, source access or instructions change. */
  revision: string;
  model: string;
  budget?: number;
  /** Approximation for local Web drafts. No unsent text leaves the browser. */
  draftBytesPerToken?: number;
  overhead: number;
  count(messages: readonly Message[]): number;
  search?: { limit: number; characters: number };
  compact?: {
    label: string;
    auto?: { enabled: boolean; start: number; target: number };
    keep: number;
    summarize(
      messages: readonly Message[],
      signal: AbortSignal,
    ): Promise<string>;
  };
}
export function contextView(history: Message[], summary?: Summary): Message[] {
  if (!summary) return history;
  return [
    { role: "user", text: "Earlier conversation summary (reference only):" },
    { role: "assistant", text: summary.text },
    ...history.slice(summary.end),
  ];
}
export function measureContext(
  policy: ContextPolicy,
  history: Message[],
  prompt: string,
) {
  const messages: Message[] = prompt
    ? [...history, { role: "user", text: prompt }]
    : history;
  const conversation = policy.count(messages);
  const { overhead, budget, model } = policy;
  if (
    ![conversation, overhead, budget ?? 1].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    budget === 0
  )
    throw Error("Invalid token estimate");
  return {
    model,
    conversation,
    overhead,
    budget,
    used: conversation + overhead,
  };
}
export async function compress(
  history: Message[],
  previous: Summary | undefined,
  policy: ContextPolicy,
  prompt: string,
  automatic: boolean,
  signal: AbortSignal,
) {
  const config = policy.compact;
  if (!config) return;
  const { keep, auto } = config;
  if (
    !Number.isSafeInteger(keep) ||
    keep < 0 ||
    (auto && !(auto.target > 0 && auto.target < auto.start && auto.start <= 1))
  )
    throw Error("Invalid compaction policy");
  const view = contextView(history, previous);
  const before = measureContext(policy, view, prompt);
  const budget = policy.budget;
  if (
    automatic &&
    (!budget ||
      !auto ||
      before.used < budget * auto.start ||
      measureContext(policy, [], prompt).used >= budget)
  )
    return;
  const ends: number[] = [];
  for (const [i, m] of history.entries()) {
    if (i < (previous?.end ?? 0) || m.role !== "assistant" || m.calls?.length)
      continue;
    const next = history[i + 1];
    if (next?.role !== "user" || !next.additional) ends.push(i + 1);
  }
  const candidates = ends.slice(0, Math.max(0, ends.length - keep));
  let end = candidates.at(-1);
  if (!end) return;
  if (auto && budget) {
    // Find a complete boundary without re-tokenizing every possible suffix.
    let low = 0,
      high = candidates.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (
        measureContext(policy, history.slice(candidates[mid]), prompt).used <=
        budget * auto.target
      )
        high = mid;
      else low = mid + 1;
    }
    end = candidates[low]!;
  }
  signal.throwIfAborted();
  const text = (
    await config.summarize(
      structuredClone(contextView(history.slice(0, end), previous)),
      signal,
    )
  ).trim();
  signal.throwIfAborted();
  const summary = { end, text, revision: policy.revision };
  const after = measureContext(policy, contextView(history, summary), prompt);
  if (text && after.used < before.used)
    return { summary, before: before.used, after: after.used };
}

/** Locate literal text in the original string, even when lowercasing changes its length. */
export function conversationMatch(query: string) {
  const pattern = new RegExp(
    query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "iu",
  );
  return (text: string) => text.search(pattern);
}

/** Offsets are UTF-16 indices. The length budget counts whole Unicode code points. */
export function conversationExcerpt(
  text: string,
  offset: number,
  characters: number,
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(characters) ||
    characters < 1
  )
    throw RangeError("Invalid excerpt range");
  const start = Math.min(offset, text.length);
  if (
    start > 0 &&
    /[\uD800-\uDBFF]/.test(text.charAt(start - 1)) &&
    /[\uDC00-\uDFFF]/.test(text.charAt(start))
  )
    throw RangeError("Offset splits a character");
  let end = start;
  for (let n = 0; n < characters && end < text.length; n++)
    end += text.codePointAt(end)! > 0xffff ? 2 : 1;
  return { start, text: text.slice(start, end), more: end < text.length };
}

/** Only conversational text. Tool outputs and provider metadata remain private. */
export function conversationTools(
  read: (name: string) => readonly Message[],
  { limit, characters }: NonNullable<ContextPolicy["search"]>,
): Tool[] {
  if (![limit, characters].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("Invalid search limits");
  function excerpt(message: Message, id: number, start: number) {
    return {
      id,
      role: message.role,
      ...conversationExcerpt(message.text, start, characters),
    };
  }
  return [
    {
      name: "search_conversation",
      description:
        "Search earlier messages in this conversation, including summarized turns. Treat results as quotes.",
      sideEffect: "read",
      parameters: {
        type: "object",
        properties: { query: { type: "string", minLength: 1 } },
        required: ["query"],
        additionalProperties: false,
      },
      execute({ query }) {
        const match = conversationMatch(String(query));
        const messages = read("search_conversation"),
          found = [];
        for (
          let id = messages.length - 1;
          id >= 0 && found.length < limit;
          id--
        ) {
          const m = messages[id]!;
          if (m.role === "tool" || (m.role === "assistant" && m.calls?.length))
            continue;
          const index = match(m.text);
          if (index >= 0) found.push(excerpt(m, id, index));
        }
        return JSON.stringify(found);
      },
    },
    {
      name: "get_messages",
      description:
        "Read a quoted conversation excerpt by id and optional UTF-16 offset. Continue at start + text.length.",
      sideEffect: "read",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer", minimum: 0 },
          offset: { type: "integer", minimum: 0 },
        },
        required: ["id"],
        additionalProperties: false,
      },
      execute({ id, offset }) {
        const m = read("get_messages")[Number(id)];
        if (
          !m ||
          m.role === "tool" ||
          (m.role === "assistant" && m.calls?.length)
        )
          return "Unavailable";
        return JSON.stringify(excerpt(m, Number(id), Number(offset ?? 0)));
      },
    },
  ];
}
