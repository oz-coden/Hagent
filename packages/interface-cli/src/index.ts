import { stdin, stdout, stderr } from "node:process";
import { createInterface } from "node:readline/promises";
import type { Agent, Approve, Handle, Message } from "hargeness";

function safe(s: string) {
  return s.replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu,
    "�",
  );
}
let prompting = false;
export function terminalApproval(): Approve {
  return async (a, signal) => {
    if (
      prompting ||
      !stdin.isTTY ||
      !stderr.isTTY ||
      signal.aborted ||
      a.expiresMs <= Date.now()
    )
      return "deny";
    prompting = true;
    const rl = createInterface({
      input: stdin,
      output: stderr,
      terminal: true,
    });
    const timeout = AbortSignal.timeout(
      Math.min(2147483647, a.expiresMs - Date.now()),
    );
    try {
      const answer = await rl.question(
        safe(JSON.stringify(a, null, 2)) + "\nType APPROVE to confirm: ",
        { signal: AbortSignal.any([timeout, signal]) },
      );
      return answer === "APPROVE" && !signal.aborted && Date.now() < a.expiresMs
        ? "allow"
        : "deny";
    } catch {
      return "deny";
    } finally {
      rl.close();
      prompting = false;
    }
  };
}
export async function terminal(
  agent: Agent,
  o: {
    session: string;
    scope: string;
    principal: string;
    once?: string;
    developmentIntent?: string;
  },
): Promise<number> {
  if (
    ![o.session, o.scope, o.principal].every(
      (k) => typeof k === "string" && k.trim(),
    )
  )
    return 2;
  if (
    o.developmentIntent !== undefined &&
    (!o.once ||
      typeof o.developmentIntent !== "string" ||
      !o.developmentIntent.trim())
  )
    return 2;
  let current: Handle | undefined,
    interrupted = false;
  const history: Message[] = [];
  const rl =
    o.once === undefined
      ? createInterface({
          input: stdin,
          output: stdout,
          terminal: !!stdin.isTTY,
        })
      : undefined;
  const interrupt = () => {
    interrupted = true;
    current?.cancel();
    rl?.close();
  };
  process.on("SIGINT", interrupt);
  rl?.on("SIGINT", interrupt);
  try {
    async function ask(input: string) {
      if (!input.trim()) return 2;
      current = agent.run({
        input,
        identity: { scope: o.scope, principal: o.principal, audience: "self" },
        session: o.session,
        history,
        ...(o.developmentIntent
          ? { intent: o.developmentIntent }
          : { pureOnly: true }),
      });
      const r = await current.result;
      current = undefined;
      for (const a of r.attempts)
        stderr.write(
          "tokens: " +
            (a.evidence.usage?.input ?? "?") +
            " in / " +
            (a.evidence.usage?.output ?? "?") +
            " out\n",
        );
      if ("text" in r) {
        stdout.write(safe(r.text) + "\n");
        if (r.kind === "limited") stderr.write("output limited\n");
        else {
          history.push(
            { role: "user", content: [{ kind: "text", text: input }] },
            {
              role: "assistant",
              calls: [],
              content: [{ kind: "text", text: r.text }],
            },
          );
          if (history.length > 12) history.splice(0, 2);
        }
        return 0;
      }
      stderr.write(
        safe(
          [
            r.kind,
            r.code,
            ...r.operations
              .filter((x) => x.status === "unknown")
              .map((x) => x.id),
          ].join(" "),
        ) + "\n",
      );
      return interrupted ? 130 : 1;
    }
    if (!rl) return await ask(o.once!);
    let status = 0;
    if (stdin.isTTY) rl.prompt();
    for await (const line of rl) {
      if (interrupted || line === "/quit") break;
      if (line.trim()) status = await ask(line);
      if (interrupted) break;
      if (stdin.isTTY) rl.prompt();
    }
    return interrupted ? 130 : status;
  } catch {
    return interrupted ? 130 : 1;
  } finally {
    process.off("SIGINT", interrupt);
    rl?.close();
  }
}
