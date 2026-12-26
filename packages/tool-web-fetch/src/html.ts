import { createRequire } from "node:module";
import Turndown from "turndown";

export interface HtmlOptions {
  format?: "text" | "markdown";
  mainContentOnly?: boolean;
  excludeTags?: readonly string[];
  lineBreakTags?: readonly string[];
}

const defaultBreaks = ["br", "p", "li", "div", "h1", "h2", "h3", "h4", "tr"];

function tags(items: readonly string[]) {
  if (items.some((item) => !/^[a-z][a-z0-9-]*$/i.test(item)))
    throw new TypeError("Expected HTML tag names");
  return items.join(",");
}

/** Parse an untrusted HTML string without requesting any linked resources. */
export function extractHtml(body: string, url: string, options: HtmlOptions = {}) {
  // Turndown uses the same DOM implementation. Load it only for HTML.
  const { createDocument } = createRequire(import.meta.url)("@mixmark-io/domino") as {
    createDocument(html: string): Document;
  };
  const document = createDocument(body);
  const title = document.querySelector("title")?.textContent?.trim() ?? "";
  const publishedAt = document.querySelector('meta[property="article:published_time"]')
    ?.getAttribute("content") ??
    document.querySelector('time[itemprop="datePublished"]')?.getAttribute("datetime") ?? null;
  const main = options.mainContentOnly ?? true;
  const excluded = [
    "script,style,noscript,template,iframe,object,embed,svg,[hidden]",
    main && "nav,aside,footer,[role=navigation]",
    tags(options.excludeTags ?? []),
  ].filter(Boolean).join(",");
  for (const node of document.querySelectorAll(excluded)) node.remove();
  const root = (main && document.querySelector("article,main,[role=main]")) ||
    document.body || document.documentElement;
  if (options.format === "text") {
    const breaks = tags(options.lineBreakTags ?? defaultBreaks);
    if (breaks) for (const el of root.querySelectorAll(breaks)) el.after("\n");
    return { title, publishedAt, content: (root.textContent ?? "").trim() };
  }
  for (const node of root.querySelectorAll("a[href],img[src]")) {
    const attr = node.tagName === "A" ? "href" : "src";
    const value = node.getAttribute(attr)!;
    if (URL.canParse(value, url) && ["https:", "http:"].includes(new URL(value, url).protocol))
      node.setAttribute(attr, new URL(value, url).href);
    else node.removeAttribute(attr);
  }
  const content = new Turndown({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
  }).turndown(root.innerHTML);
  return { title, publishedAt, content };
}
