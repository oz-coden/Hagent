import { createServer } from "node:net";
import { webInterface } from "@hargeness/interface-web";
import { randomUUID } from "node:crypto";

export async function preview(allowed = async () => true) {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const token = randomUUID();
  const who = { scope: "preview", principal: "user", audience: "self" };
  const web = webInterface({
    origin,
    authenticate: async (s) => (s === token ? who : null),
    allowed,
  });
  return { web, origin, token, who };
}
