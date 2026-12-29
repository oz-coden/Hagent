import type { Fields, Usage } from "@hagent/core";
import {
  list,
  object,
  parse,
  string,
  usage,
  type Connection,
} from "@hagent/provider-http";

const endpoint = "/v1/responses";
const statuses = [
  "validating",
  "in_progress",
  "finalizing",
  "cancelling",
  "completed",
  "failed",
  "expired",
  "cancelled",
] as const;

export interface OpenAIBatchInput {
  model: string;
  instructions?: string;
  maxOutputTokens?: number;
  requests: readonly { customId: string; input: string }[];
}

export interface OpenAIBatchJob {
  id: string;
  inputFileId: string;
  status: (typeof statuses)[number];
  outputFileId: string | null;
  errorFileId: string | null;
  counts: { total: number; completed: number; failed: number } | null;
  errors: { code: string; line: number | null }[];
}

export interface OpenAIBatchPage {
  jobs: OpenAIBatchJob[];
  /** Cursor from the unfiltered page, even if no Responses jobs matched. */
  nextAfter: string | null;
}

export type OpenAIBatchRecovery =
  | { status: "not_found" }
  | { status: "found"; job: OpenAIBatchJob }
  | { status: "ambiguous"; ids: string[] };

export type OpenAIBatchResult = {
  customId: string;
  statusCode: number | null;
  usage?: Usage;
} & ({ ok: true; text: string } | { ok: false; code: string });

function required(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error("Expected non-empty batch text or ID");
  return value;
}

function id(value: unknown, kind: "batch" | "file"): string {
  const key = required(value);
  if (!key.startsWith(kind) || !/^(?:batch|file)[_-][a-zA-Z0-9_-]+$/.test(key))
    throw new Error("Invalid OpenAI " + kind + " ID");
  return key;
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid batch count");
  return value;
}

/** Build a single-model JSONL file offline. No request is sent. */
export function openaiBatchFile({
  model,
  instructions,
  maxOutputTokens,
  requests,
}: OpenAIBatchInput): File {
  required(model);
  if (instructions !== undefined) required(instructions);
  if (maxOutputTokens !== undefined && !count(maxOutputTokens))
    throw new Error("Expected a positive token limit");
  if (!Array.isArray(requests) || !requests.length || requests.length > 50_000)
    throw new Error("Expected 1 to 50000 batch requests");
  const seen = new Set<string>();
  const parts: string[] = [];
  let bytes = 0;
  for (const { customId, input } of requests) {
    if (seen.has(required(customId))) throw new Error("Duplicate customId");
    seen.add(customId);
    const line =
      JSON.stringify({
        custom_id: customId,
        method: "POST",
        url: endpoint,
        body: {
          model,
          input: required(input),
          instructions,
          max_output_tokens: maxOutputTokens,
          store: false,
        },
      }) + "\n";
    bytes += Buffer.byteLength(line);
    if (bytes > 200_000_000) throw new Error("Batch file exceeds 200 MB");
    parts.push(line);
  }
  return new File(parts, "batch.jsonl", { type: "application/jsonl" });
}

function errorCode(value: unknown): string {
  const code = value && object(value).code;
  return typeof code === "string" && /^[\w.-]{1,128}$/.test(code)
    ? code
    : "request_failed";
}

function job(data: Fields): OpenAIBatchJob {
  const status = statuses.find((s) => s === data.status);
  if (!status || data.endpoint !== endpoint)
    throw new Error("Expected an OpenAI Responses batch");
  const counts =
    data.request_counts == null ? null : object(data.request_counts);
  return {
    id: id(data.id, "batch"),
    inputFileId: id(data.input_file_id, "file"),
    status,
    outputFileId:
      data.output_file_id == null ? null : id(data.output_file_id, "file"),
    errorFileId:
      data.error_file_id == null ? null : id(data.error_file_id, "file"),
    counts: counts && {
      total: count(counts.total),
      completed: count(counts.completed),
      failed: count(counts.failed),
    },
    errors: list(data.errors == null ? null : object(data.errors).data).map(
      (e) => ({
        code: errorCode(e),
        line: e.line == null ? null : count(e.line),
      }),
    ),
  };
}

function result(row: Fields): OpenAIBatchResult {
  const customId = required(row.custom_id);
  const response = row.response == null ? null : object(row.response);
  const statusCode = response && count(response.status_code);
  if (row.error)
    return { customId, statusCode, ok: false, code: errorCode(row.error) };
  if (!response) throw new Error("Missing batch response");
  const body = response.body == null ? {} : object(response.body);
  const info = {
    customId,
    statusCode,
    ...(body.usage == null
      ? {}
      : {
          usage: usage(object(body.usage), [
            "input_tokens",
            "output_tokens",
            "total_tokens",
          ]),
        }),
  };
  if (statusCode !== 200 || body.error)
    return { ...info, ok: false, code: errorCode(body.error) };
  if (body.status !== "completed" || body.incomplete_details)
    return { ...info, ok: false, code: "incomplete" };
  let text = "";
  for (const item of list(body.output)) {
    if (item.status != null && item.status !== "completed")
      return { ...info, ok: false, code: "incomplete" };
    if (item.type === "reasoning") continue;
    if (item.type !== "message")
      return { ...info, ok: false, code: "unsupported" };
    for (const part of list(item.content)) {
      if (part.type === "refusal")
        return { ...info, ok: false, code: "refusal" };
      if (part.type !== "output_text")
        return { ...info, ok: false, code: "unsupported" };
      text += string(part.text);
    }
  }
  return text
    ? { ...info, ok: true, text }
    : { ...info, ok: false, code: "empty" };
}

// Decode across UTF-8 boundaries and release the reader on early iterator exit.
async function* rows(response: Response, signal: AbortSignal) {
  if (!response.body) throw new Error("Missing batch file");
  const reader = response.body
    .pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
    .getReader();
  let pending = "";
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const lines = value.split("\n");
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      if (pending.length > 16_777_216)
        throw new Error("Batch result line too large");
      for (const line of lines) {
        signal.throwIfAborted();
        if (line.length > 16_777_216)
          throw new Error("Batch result line too large");
        if (line.trim()) yield parse(line);
      }
    }
    if (pending.trim()) yield parse(pending);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Explicit, resumable Batch API operations, independent of the turn loop. */
export function openaiBatch({
  apiKey,
  fetch: send = fetch,
}: Pick<Connection, "apiKey" | "fetch">) {
  if (!apiKey?.trim() || /[\r\n]/.test(apiKey))
    throw new Error("Invalid API key");

  async function request(
    path: string,
    signal: AbortSignal,
    body?: FormData | Fields,
  ) {
    signal.throwIfAborted();
    const headers = new Headers({ authorization: "Bearer " + apiKey });
    const init: RequestInit = { headers, signal, redirect: "error" };
    if (body) {
      init.method = "POST";
      if (body instanceof FormData) init.body = body;
      else {
        headers.set("content-type", "application/json");
        init.body = JSON.stringify(body);
      }
    }
    const res = await send("https://api.openai.com/v1/" + path, init);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error("OpenAI Batch HTTP " + res.status);
    }
    return res;
  }

  async function page(
    { after, limit = 20 }: { after?: string; limit?: number } = {},
    signal = AbortSignal.timeout(120_000),
  ): Promise<OpenAIBatchPage> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError("Expected a batch page size between 1 and 100");
    const params = new URLSearchParams({ limit: String(limit) });
    if (after !== undefined) params.set("after", id(after, "batch"));
    const response = await request("batches?" + params, signal);
    const data = parse(await response.text());
    signal.throwIfAborted();
    if (!Array.isArray(data.data) || typeof data.has_more !== "boolean")
      throw new Error("Invalid batch page");
    const all = list(data.data);
    const jobs: OpenAIBatchJob[] = [];
    for (const entry of all) {
      id(entry.id, "batch");
      if (required(entry.endpoint) === endpoint) jobs.push(job(entry));
    }
    if (!data.has_more) return { jobs, nextAfter: null };
    const nextAfter = id(data.last_id, "batch");
    if (nextAfter !== all.at(-1)?.id || nextAfter === after)
      throw new Error("Invalid batch cursor");
    return { jobs, nextAfter };
  }

  async function read(batchId: string, signal: AbortSignal, cancel = false) {
    const path = "batches/" + id(batchId, "batch");
    const res = cancel
      ? await request(path + "/cancel", signal, {})
      : await request(path, signal);
    const data = job(parse(await res.text()));
    if (data.id !== batchId) throw new Error("Batch ID mismatch");
    return data;
  }

  return {
    async upload(
      input: OpenAIBatchInput,
      signal = AbortSignal.timeout(120_000),
    ) {
      signal.throwIfAborted();
      const form = new FormData();
      form.set("purpose", "batch");
      form.set("file", openaiBatchFile(input));
      const res = await request("files", signal, form);
      return id(parse(await res.text()).id, "file");
    },
    async create(inputFileId: string, signal = AbortSignal.timeout(120_000)) {
      const res = await request("batches", signal, {
        endpoint,
        input_file_id: id(inputFileId, "file"),
        completion_window: "24h",
      });
      const data = job(parse(await res.text()));
      if (data.inputFileId !== inputFileId)
        throw new Error("Input file ID mismatch");
      return data;
    },
    retrieve(batchId: string, signal = AbortSignal.timeout(120_000)) {
      return read(batchId, signal);
    },
    list: page,
    /** Read-only reconciliation of an uncertain create. Never resend a paid request. */
    async recover(
      inputFileId: string,
      signal = AbortSignal.timeout(120_000),
    ): Promise<OpenAIBatchRecovery> {
      id(inputFileId, "file");
      const matches = new Map<string, OpenAIBatchJob>();
      const cursors = new Set<string>();
      let after: string | null = null;
      do {
        const { jobs, nextAfter }: OpenAIBatchPage = await page(
          after ? { after, limit: 100 } : { limit: 100 },
          signal,
        );
        for (const item of jobs) {
          if (item.inputFileId === inputFileId) matches.set(item.id, item);
        }
        if (nextAfter && cursors.has(nextAfter))
          throw new Error("Repeated batch cursor");
        if (nextAfter) cursors.add(nextAfter);
        after = nextAfter;
      } while (after);
      const first = matches.values().next().value;
      if (!first) return { status: "not_found" };
      if (matches.size > 1)
        return { status: "ambiguous", ids: [...matches.keys()] };
      return { status: "found", job: first };
    },
    async cancel(
      target: string | Pick<OpenAIBatchJob, "id" | "inputFileId">,
      signal = AbortSignal.timeout(120_000),
    ) {
      const batchId = typeof target === "string" ? target : target.id;
      const expected =
        typeof target === "string" ? null : id(target.inputFileId, "file");
      const current = await read(batchId, signal);
      if (expected && current.inputFileId !== expected)
        throw new Error("Input file ID mismatch");
      if (current.status !== "validating" && current.status !== "in_progress")
        return current;
      const cancelled = await read(batchId, signal, true);
      if (current.inputFileId !== cancelled.inputFileId)
        throw new Error("Input file ID mismatch");
      return cancelled;
    },
    async *results(
      batchId: string,
      signal = AbortSignal.timeout(120_000),
    ): AsyncGenerator<OpenAIBatchResult> {
      const data = await read(batchId, signal);
      if (data.status === "failed")
        throw new Error("Batch failed; retrieve job errors");
      if (!["completed", "expired", "cancelled"].includes(data.status))
        throw new Error("Batch is not finished");
      const seen = new Set<string>();
      for (const file of [data.outputFileId, data.errorFileId]) {
        if (!file) continue;
        const res = await request("files/" + file + "/content", signal);
        for await (const row of rows(res, signal)) {
          const item = result(row);
          if (seen.has(item.customId))
            throw new Error("Duplicate result customId");
          seen.add(item.customId);
          yield item;
        }
      }
      if (
        data.status === "completed" &&
        (!seen.size || (data.counts && seen.size !== data.counts.total))
      )
        throw new Error("Missing batch results");
    },
  };
}
