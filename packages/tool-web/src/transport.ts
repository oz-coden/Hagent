import { resolve4, resolve6 } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { TLSSocket } from "node:tls";

export function check(x: unknown): asserts x {
  if (!x) throw Error("Web request unavailable");
}
const deny = new BlockList();
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.31.196.0/24",
  "192.52.193.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "192.175.48.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20",
  "2620:4f:8000::/48",
]) {
  const [ip, bits] = cidr.split("/");
  deny.addSubnet(ip!, Number(bits), isIP(ip!) === 4 ? "ipv4" : "ipv6");
}
function publicAddress(ip: string) {
  const kind = isIP(ip);
  return (
    (kind === 4 ||
      (kind === 6 && /^[23][\da-f]{3}:/i.test(ip) && !ip.includes("%"))) &&
    !deny.check(ip, kind === 4 ? "ipv4" : "ipv6")
  );
}
export function httpsUrl(s: unknown) {
  check(
    typeof s === "string" &&
      s.length <= 2048 &&
      !/[\s\\\x00-\x1f]/.test(s) &&
      s.startsWith("https://"),
  );
  const u = new URL(s);
  check(
    u.protocol === "https:" &&
      !u.port &&
      !u.username &&
      !u.password &&
      !u.hash &&
      !s.split("/")[2]!.includes("@") &&
      u.hostname.includes(".") &&
      !isIP(u.hostname) &&
      u.hostname
        .split(".")
        .every((x) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x)) &&
      !/\.(local|localhost|internal|home|lan|onion|arpa)$/.test(u.hostname),
  );
  return u;
}
type RequestSpec = {
  address: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
};
export type WebTransport = {
  resolve(host: string): Promise<string[]>;
  exchange(req: RequestSpec): Promise<{
    status: number;
    mime: string;
    bytes: Uint8Array;
    peer: string;
    encoding?: string;
  }>;
};
const cap = 1048576;
const transport: WebTransport = {
  async resolve(host) {
    const answers = await Promise.all(
      [resolve4(host), resolve6(host)].map((p) =>
        p.catch((e) => {
          if (e.code === "ENODATA") return [];
          throw Error("DNS unavailable");
        }),
      ),
    );
    return answers.flat();
  },
  exchange({ address, url, headers, body, signal }) {
    const u = new URL(url);
    return new Promise((resolve, reject) => {
      // Connect to the single validated address, with the original TLS and HTTP identity.
      const req = request(
        {
          hostname: address,
          port: 443,
          servername: u.hostname,
          agent: false,
          method: body ? "POST" : "GET",
          path: u.pathname + u.search,
          headers: {
            ...headers,
            host: u.hostname,
            "accept-encoding": "identity",
          },
          signal,
          rejectUnauthorized: true,
          maxHeaderSize: 16384,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let n = 0;
          res.on("error", reject);
          res.on("data", (buf: Buffer) => {
            n += buf.length;
            if (n > cap) res.destroy(Error("Response too large"));
            else chunks.push(buf);
          });
          res.on("end", () => {
            if (!res.complete || n > cap)
              return reject(Error("Incomplete response"));
            resolve({
              peer: address,
              mime: res.headers["content-type"] ?? "",
              encoding: res.headers["content-encoding"] ?? "identity",
              status: res.statusCode ?? 0,
              bytes: Buffer.concat(chunks),
            });
          });
        },
      );
      req.on("error", reject);
      req.on("socket", (s) => {
        s.once("secureConnect", () => {
          if (
            !(s instanceof TLSSocket) ||
            !s.authorized ||
            s.remoteAddress !== address
          ) {
            req.destroy(Error("Peer mismatch"));
            return;
          }
          req.end(body);
        });
      });
    });
  },
};
export async function receive(
  u: URL,
  signal: AbortSignal,
  io: WebTransport = transport,
  recheck: () => Promise<void>,
  opts: { headers: Record<string, string>; body?: string } = { headers: {} },
) {
  signal.throwIfAborted();
  const addresses = await io.resolve(u.hostname);
  check(addresses.length && addresses.every(publicAddress));
  const address = addresses[0]!;
  await recheck();
  signal.throwIfAborted();
  const r = await io.exchange({ ...opts, address, url: u.href, signal });
  signal.throwIfAborted();
  check(
    r.peer === address &&
      r.status === 200 &&
      r.bytes.length <= cap &&
      (!r.encoding || r.encoding === "identity"),
  );
  return {
    mime: r.mime.split(";")[0]!.trim().toLowerCase(),
    text: new TextDecoder("utf8", { fatal: true }).decode(r.bytes),
  };
}
