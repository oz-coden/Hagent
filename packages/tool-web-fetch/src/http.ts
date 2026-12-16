import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import ipaddr from "ipaddr.js";
import { ToolError } from "@hargeness/core";

interface PageResponse extends AsyncIterable<Uint8Array> {
  statusCode?: number | undefined;
  headers: {
    location?: string | undefined;
    "content-type"?: string | undefined;
    "content-length"?: string | undefined;
    "content-encoding"?: string | undefined;
  };
  destroy(): void;
}
export interface Transport {
  resolve?(host: string): Promise<string[]>;
  request?(
    url: URL,
    address: string,
    signal: AbortSignal,
  ): Promise<PageResponse>;
}
export function fail(code: string, message: string): never {
  throw new ToolError({ code, message });
}
function normalize(input: string, base?: URL) {
  if (!URL.canParse(input, base)) fail("INVALID_URL", "Invalid URL");
  const url = new URL(input, base);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.port ||
    url.username ||
    url.password
  )
    fail(
      "INVALID_URL",
      "Expected HTTP(S) with standard port and no credentials",
    );
  url.hash = "";
  return url;
}
function publicAddress(address: string) {
  if (!isIP(address) || address.includes("%") || address === "168.63.129.16")
    return false;
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast") return false;
  return ip.kind() === "ipv4" || (ip.toByteArray()[0]! & 224) === 32;
}
function request(url: URL, address: string, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const send = url.protocol === "https:" ? https : http;
    const req = send(
      url,
      {
        signal,
        agent: false,
        family: isIP(address),
        lookup: (_host, _options, cb) => cb(null, address, isIP(address)),
        headers: {
          accept: "text/html, application/xhtml+xml, text/plain",
          "accept-encoding": "identity",
        },
      },
      resolve,
    );
    req.on("error", reject);
    req.end();
  });
}
export type Allow = (
  url: string,
  previous?: string,
) => boolean | Promise<boolean>;
export async function authorize(chain: string[], allow: Allow) {
  for (let i = 0; i < chain.length; i++)
    if ((await allow(chain[i]!, chain[i - 1])) !== true)
      fail("DENIED", "Page access denied");
}
export async function download(
  input: string,
  allow: Allow,
  signal: AbortSignal,
  transport: Transport = {},
) {
  const chain: string[] = [];
  let url = normalize(input);
  for (;;) {
    signal.throwIfAborted();
    if ((await allow(url.href, chain.at(-1))) !== true)
      fail("DENIED", "Page access denied");
    chain.push(url.href);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host)
      ? [host]
      : transport.resolve
        ? await transport.resolve(host)
        : (await lookup(host, { all: true })).map((row) => row.address);
    if (!addresses.length || !addresses.every(publicAddress))
      fail("DENIED", "Public addresses required");
    signal.throwIfAborted();
    const res = await (transport.request ?? request)(
      url,
      addresses[0]!,
      signal,
    );
    try {
      const status = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        if (chain.length > 4) fail("REDIRECT_LIMIT", "Too many redirects");
        url = normalize(res.headers.location, url);
        continue;
      }
      if (status < 200 || status >= 300)
        fail("PAGE_HTTP", "Page HTTP " + status);
      const type = res.headers["content-type"] ?? "";
      const mime = type.split(";")[0]!.trim().toLowerCase();
      if (
        !["text/html", "application/xhtml+xml", "text/plain"].includes(mime) ||
        !["identity", ""].includes(res.headers["content-encoding"] ?? "")
      )
        fail("UNSUPPORTED", "Unsupported page type or encoding");
      const max = 1024 * 1024;
      if (Number(res.headers["content-length"]) > max)
        fail("TOO_LARGE", "Page exceeds 1 MiB");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res) {
        signal.throwIfAborted();
        const buffer = Buffer.from(chunk);
        size += buffer.length;
        if (size > max) fail("TOO_LARGE", "Page exceeds 1 MiB");
        chunks.push(buffer);
      }
      signal.throwIfAborted();
      const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(type)?.[1] ?? "utf-8";
      return {
        url: url.href,
        chain,
        mime,
        body: new TextDecoder(charset).decode(Buffer.concat(chunks)),
      };
    } finally {
      res.destroy();
    }
  }
}
