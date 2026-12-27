import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { cli } from "@hagent/interface-cli";

import { withExtensions } from "./extensions.mjs";

const providers = new Map([
  [
    "openai",
    [
      "OPENAI_API_KEY",
      async () => (await import("@hagent/provider-openai")).openai,
    ],
  ],
  [
    "openai-responses",
    [
      "OPENAI_API_KEY",
      async () => (await import("@hagent/provider-openai")).openaiResponses,
    ],
  ],
  [
    "openrouter",
    [
      "OPENROUTER_API_KEY",
      async () => (await import("@hagent/provider-openrouter")).openrouter,
    ],
  ],
  [
    "gemini",
    [
      "GEMINI_API_KEY",
      async () => (await import("@hagent/provider-gemini")).gemini,
    ],
  ],
]);

function number(value) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n))
    throw new Error("Expected a non-negative integer");
  return n;
}
async function main() {
  const str = { type: "string" };
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      temporary: { type: "boolean" },
      image: str,
      "vision-model": str,
      provider: str,
      model: str,
      system: str,
      cwd: str,
      skills: str,
      skill: { ...str, multiple: true },
      files: str,
      "write-files": { type: "boolean" },
      mcp: { ...str, multiple: true },
      shell: { type: "boolean" },
      help: { type: "boolean" },
      "max-turns": str,
      "max-calls": str,
      "timeout-ms": str,
      "shell-timeout-ms": str,
      "max-bytes": str,
    },
  });
  if (v.help) {
    console.log(`npm run cli -- --provider openai|openai-responses|openrouter|gemini --model MODEL [options] "依頼"
  --temporary                  一時チャット（履歴を保存しない）
  --image FILE [--vision-model MODEL]  画像を添付
  --files DIR                  配下の一覧、テキストの読み取りと検索
  --write-files                --files に作成と編集を追加（移動・削除は含まない）
  --mcp FILE                   信頼済みの MCP 接続設定 JSON（複数指定可）
  --shell                      実行ユーザーの権限で任意のコマンドを許可
  --cwd DIR                    Shell の開始位置
  --skills DIR [--skill NAME]  Skill 集合と選択する名前（複数指定可）
  --system TEXT                システム指示
  --max-turns N --max-calls N  モデル要求と Tool 実行の上限（既定 20 / 30）
  --timeout-ms N               Run の期限（既定 0 で無期限）
  --shell-timeout-ms N         各コマンドの期限（既定 120000、0 で無期限）
  --max-bytes N                stdout / stderr ごとの取得上限（既定 65536）`);
    return 0;
  }
  const config = providers.get(v.provider);
  const prompt = positionals.join(" ");
  if (!config || !v.model?.trim() || !prompt.trim())
    throw new Error("Specify --provider, --model and a prompt. See --help.");
  const [key, load] = config;
  const apiKey = process.env[key];
  if (!apiKey?.trim()) throw new Error("Set " + key);
  const provider = (await load())({ apiKey });
  const tools = [];
  if (v.shell) {
    const { shell } = await import("@hagent/tool-shell");
    const cwd = resolve(v.cwd ?? ".");
    const env = { ...process.env };
    for (const [name] of providers.values()) delete env[name];
    tools.push(
      shell({
        cwd,
        env,
        timeoutMs: number(v["shell-timeout-ms"] ?? "120000"),
        maxBytes: number(v["max-bytes"] ?? "65536"),
      }),
    );
    console.error(
      "[host shell] 任意コマンドの実行を許可 " + JSON.stringify(cwd),
    );
  } else if (
    v.cwd !== undefined ||
    v["shell-timeout-ms"] !== undefined ||
    v["max-bytes"] !== undefined
  )
    throw new Error("Shell options require --shell");
  if (v.skills) {
    const { discoverSkills, skillTool } = await import("@hagent/skills");
    tools.push(skillTool(await discoverSkills(v.skills, v.skill)));
  } else if (v.skill) throw new Error("--skill requires --skills");
  const timeout = number(v["timeout-ms"] ?? "0");
  if (timeout > 2147483647) throw new Error("Run timeout too long");
  const images = [];
  if (v.image) {
    const { imageInput } = await import("@hagent/core");
    const { basename, extname } = await import("node:path");
    const { readFile } = await import("node:fs/promises");
    const ext = extname(v.image).toLowerCase().slice(1);
    images.push(
      imageInput(
        basename(v.image),
        "image/" + (ext === "jpg" ? "jpeg" : ext),
        await readFile(v.image),
      ),
    );
  }
  const signal = timeout ? AbortSignal.timeout(timeout) : undefined;
  const result = await withExtensions(v, tools, signal, (tools) =>
    cli(prompt, {
      temporary: v.temporary,
      temporaryTools: tools.map((t) => t.name),
      images,
      vision: () => v["vision-model"] ?? true,
      provider,
      model: v.model,
      tools,
      system:
        v.system ??
        "利用できるツールに応じて依頼を実行し、変更と検証結果を正確に報告してください。関連する Skill があれば本文を先に読んでください。",
      maxTurns: number(v["max-turns"] ?? "20"),
      maxCalls: number(v["max-calls"] ?? "30"),
      signal,
    }),
  );
  return { completed: 0, failed: 1, limited: 2, cancelled: 130 }[result.status];
}
try {
  process.exitCode = await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
