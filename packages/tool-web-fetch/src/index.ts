import { createRequire } from "node:module";
import Turndown from "turndown";
import { defineTool, isToolError } from "@hargeness/core";
import {
  authorize,
  download,
  fail,
  type Allow,
  type Transport,
} from "./http.js";
export type { Allow, Transport };
export interface PageInput {
  url?: string;
  pageId?: string;
  format?: "markdown" | "text" | "raw";
  mainContentOnly?: boolean;
  mode?: "default" | "refresh" | "no-store";
  find?: string;
  contextLines?: number;
  startLine?: number;
  endLine?: number;
}
export interface PageOptions {
  allow: Allow;
  transport?: Transport;
  ttlMs?: number;
  now?: () => number;
  extract?: (
    body: string,
    url: string,
    format: "markdown" | "text",
    main: boolean,
  ) => string;
}
export interface PageResult {
  url: string;
  pageId?: string;
  lines: number;
  content: string;
  truncated: boolean;
}
interface Snapshot {
  current: boolean;
  chain: string[];
  key: string;
  url: string;
  expires: number;
  body: string;
}
function convert(
  body: string,
  url: string,
  format: "text" | "markdown",
  main: boolean,
) {
  const { parseHTML } = createRequire(import.meta.url)("linkedom") as {
    parseHTML(html: string): { document: Document };
  };
  const { document } = parseHTML(body);
  for (const node of document.querySelectorAll(
    "script,style,noscript,template,iframe,object,embed,svg,[hidden]",
  ))
    node.remove();
  if (main)
    for (const node of document.querySelectorAll(
      "nav,aside,footer,[role=navigation]",
    ))
      node.remove();
  const root =
    (main && document.querySelector("article,main,[role=main]")) ||
    document.querySelector("body") ||
    document;
  for (const node of root.querySelectorAll("a[href],img[src]")) {
    const attr = node.tagName === "A" ? "href" : "src";
    const value = node.getAttribute(attr)!;
    if (
      URL.canParse(value, url) &&
      ["https:", "http:"].includes(new URL(value, url).protocol)
    )
      node.setAttribute(attr, new URL(value, url).href);
    else node.removeAttribute(attr);
  }
  if (format === "text") {
    for (const el of root.querySelectorAll("br,p,li,div,h1,h2,h3,h4,tr"))
      el.after("\n");
    return (
      root.textContent ??
      document.documentElement?.textContent ??
      ""
    ).trim();
  }
  return new Turndown({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
  }).turndown("innerHTML" in root ? root.innerHTML : document.toString());
}
function select(
  page: Snapshot,
  id: string | undefined,
  input: PageInput,
): PageResult {
  const lines = page.body.split("\n");
  const start = (input.startLine ?? 1) - 1,
    end = Math.min(input.endLine ?? lines.length, lines.length);
  const needle = input.find?.toLowerCase(),
    context = input.contextLines ?? 2;
  if (start >= lines.length || end <= start)
    fail("RANGE", "Invalid line range");
  let content = "",
    truncated = end < lines.length || start > 0,
    until = -1;
  for (let i = start; i < end; i++) {
    if (needle && !lines[i]!.toLowerCase().includes(needle)) continue;
    const left = needle ? Math.max(start, i - context, until + 1) : i;
    until = needle ? Math.min(end - 1, i + context) : i;
    for (let j = left; j <= until; j++) {
      const line = (content ? "\n" : "") + (j + 1) + " " + lines[j]!;
      if (content.length + line.length > 14000) {
        content += line.slice(0, 14000 - content.length);
        truncated = true;
        break;
      }
      content += line;
    }
    if (content.length >= 14000) {
      truncated = true;
      break;
    }
  }
  return {
    url: page.url,
    ...(id && { pageId: id }),
    lines: lines.length,
    content,
    truncated,
  };
}
export function webFetch(options: PageOptions) {
  const { allow, now = Date.now, ttlMs = 300000 } = options;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)
    throw RangeError("Invalid TTL");
  const pages = new Map<string, Snapshot>();
  // While requests overlap, remember newer successes even after TTL expiry or eviction.
  let sequence = 0;
  const pending = new Set<{ key: string; order: number; current: boolean }>();
  const line = { type: "integer", minimum: 1 };
  return defineTool<PageInput, PageResult>({
    name: "get_web_page",
    description:
      "Fetch untrusted public page data or inspect a snapshot by pageId. Lines start at 1. Use refresh to bypass cached content.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        url: { type: "string", minLength: 1, maxLength: 8192 },
        pageId: { type: "string", minLength: 1 },
        format: { enum: ["markdown", "text", "raw"] },
        mainContentOnly: { type: "boolean" },
        mode: { enum: ["default", "refresh", "no-store"] },
        find: { type: "string", minLength: 1, maxLength: 256 },
        contextLines: { type: "integer", minimum: 0, maximum: 20 },
        startLine: line,
        endLine: line,
      },
      oneOf: [{ required: ["url"] }, { required: ["pageId"] }],
    },
    sideEffect: "read",
    timeoutMs: 15000,
    async execute(input, { signal }) {
      for (const [id, page] of pages)
        if (page.expires <= now()) pages.delete(id);
      const {
        url,
        pageId,
        format = "markdown",
        mainContentOnly = true,
        mode = "default",
      } = input;
      if (
        pageId &&
        (mode !== "default" ||
          input.format !== undefined ||
          input.mainContentOnly !== undefined)
      )
        fail("INVALID_ARGUMENTS", "Use URL to change snapshot settings");
      const key = JSON.stringify([url, format, mainContentOnly]);
      const hit = pageId
        ? ([pageId, pages.get(pageId)] as const)
        : mode === "default"
          ? [...pages]
              .reverse()
              .find(([, page]) => page.current && page.key === key)
          : undefined;
      if (hit?.[1]) {
        await authorize(hit[1].chain, allow);
        signal.throwIfAborted();
        return select(hit[1], hit[0], input);
      }
      if (!url) fail("MISSING_PAGE", "Page expired or unavailable");
      const ticket = { key, order: ++sequence, current: true };
      if (mode !== "no-store") pending.add(ticket);
      let data;
      try {
        data = await download(url, allow, signal, options.transport);
      } catch (error) {
        signal.throwIfAborted();
        if (isToolError(error)) throw error;
        fail("PAGE_FETCH", "Unable to fetch page");
      } finally {
        pending.delete(ticket);
      }
      const body = (
        format === "raw" || data.mime === "text/plain"
          ? data.body
          : (options.extract ?? convert)(
              data.body,
              data.url,
              format,
              mainContentOnly,
            )
      ).replace(/\r\n?/g, "\n");
      const page = {
        current: ticket.current,
        url: data.url,
        chain: data.chain,
        body,
        key,
        expires: now() + ttlMs,
      };
      const id = mode === "no-store" ? undefined : crypto.randomUUID();
      const result = select(page, id, input);
      if (id) {
        for (const other of pending)
          if (other.key === key && other.order < ticket.order)
            other.current = false;
        if (page.current) {
          for (const prior of pages.values())
            if (prior.key === key) prior.current = false;
        }
        if (pages.size >= 8) {
          const stale = [...pages].find(([, snapshot]) => !snapshot.current);
          pages.delete(stale?.[0] ?? pages.keys().next().value!);
        }
        pages.set(id, page);
      }
      return result;
    },
  });
}
