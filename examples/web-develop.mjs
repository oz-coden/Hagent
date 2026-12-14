// One trusted operator on a dedicated POSIX host. Shell can run any command.
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { serveWeb } from "@hargeness/interface-web";
import { openaiResponses } from "@hargeness/provider-openai";
import { shell } from "@hargeness/tool-shell";

const { values } = parseArgs({
  options: {
    model: { type: "string" },
    cwd: { type: "string" },
    port: { type: "string", default: "8787" },
  },
});
const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey?.trim() || !values.model?.trim() || !values.cwd?.trim()) {
  throw new Error("Set OPENAI_API_KEY and specify --model MODEL --cwd PROJECT");
}
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || port > 65535)
  throw new Error("Expected --port 0..65535");
const cwd = resolve(values.cwd);
if (!statSync(cwd).isDirectory())
  throw new Error("Expected a project directory");

const provider = openaiResponses({ apiKey });
const { PATH, HOME, LANG } = process.env;
const terminal = shell({ cwd, env: { PATH, HOME, LANG } });
const host = await serveWeb({
  port,
  onError: (error) => console.error(error.message),
  agent() {
    return {
      provider,
      model: values.model,
      system:
        "依頼に応じて作業ディレクトリで開発を行い、変更点と検証結果を報告してください。",
      tools: [terminal],
      maxTurns: 12,
      maxCalls: 30,
      signal: AbortSignal.timeout(300000),
    };
  },
});
console.error(
  "外部 API と任意の Shell コマンドを許可しています。起動リンクは共有禁止です。",
);
console.log(host.url);
process.once("SIGINT", () => host.close());
process.once("SIGTERM", () => host.close());
