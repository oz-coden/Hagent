import { mkdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";

const providers = {
  openai: ["provider-openai", "openaiResponses", "OPENAI_API_KEY"],
  openrouter: ["provider-openrouter", "openrouter", "OPENROUTER_API_KEY"],
  gemini: ["provider-gemini", "gemini", "GEMINI_API_KEY"],
} as const;
export type Provider = "demo" | keyof typeof providers;
export type Interface = "direct" | "cli" | "web";

const demo = `const model = "local-demo";
const provider = {
  capabilities: { streaming: true, tools: false },
  async generate({ messages, onText }) {
    const text = "Demo: " + messages.findLast(m => m.role === "user")?.text;
    onText?.(text);
    return { text };
  },
};`;

const entries = {
  direct: `const result = await run(process.argv.slice(2).join(" ") || "Hello", agent);
console.log(result.text);
if (result.status !== "completed") process.exitCode = 1;`,
  cli: `const result = await cli(process.argv.slice(2).join(" ") || "Hello", agent);
if (result.status !== "completed") process.exitCode = 1;`,
  web: `const host = await serveWeb({ agent: () => ({ ...agent }) });
console.log("Private local link (do not share):", host.url);
process.once("SIGINT", () => host.close());
process.once("SIGTERM", () => host.close());`,
};

/** Generate editable sources without filesystem access or provider requests. */
export function starter(
  options: { interface?: Interface; provider?: Provider } = {},
) {
  const ui = options.interface ?? "cli";
  const service = options.provider ?? "demo";
  if (
    !Object.hasOwn(entries, ui) ||
    (service !== "demo" && !Object.hasOwn(providers, service))
  )
    throw Error("Unknown interface or provider");
  const dependencies: Record<string, string> = { "@hagent/core": "^0.1.2" };
  const imports: string[] = [];
  if (ui === "direct") imports.push('import { run } from "@hagent/core";');
  else {
    dependencies["@hagent/interface-" + ui] =
      ui === "cli" ? "^0.2.0" : "^0.2.2";
    imports.push(
      `import { ${ui === "cli" ? "cli" : "serveWeb"} } from "@hagent/interface-${ui}";`,
    );
  }
  let config = demo;
  let env = "";
  if (service !== "demo") {
    const [pkg, factory, key] = providers[service];
    dependencies["@hagent/" + pkg] = "^0.1.1";
    imports.push(`import { ${factory} } from "@hagent/${pkg}";`);
    env = `HAGENT_MODEL=\n${key}=\n`;
    config = `const model = process.env.HAGENT_MODEL?.trim();
const apiKey = process.env.${key}?.trim();
if (!model || !apiKey) {
  console.error("Set HAGENT_MODEL and ${key} in .env or the environment.");
  process.exit(1);
}
const provider = ${factory}({ apiKey });`;
  }
  if (service !== "demo" && ui !== "web") {
    config += `
if (!process.argv.slice(2).join(" ").trim()) {
  console.error('Pass a prompt with npm start -- "Hello"');
  process.exit(1);
}`;
  }
  const app = `${imports.join("\n")}

${config}
const agent = { provider, model, maxTurns: 1, tools: [] };

if (process.argv[2] === "--doctor") {
  console.log("OK: ${ui} / ${service} (no network request)");
  process.exit(0);
}

${entries[ui]}
`;
  const command = ui === "web" ? "npm start" : 'npm start -- "Hello"';
  const notes =
    service === "demo"
      ? "ローカルで入力をそのまま返すデモです。外部 API は使用しません。"
      : "起動前に .env.example を .env にコピーし、モデル ID と API キーを設定してください。依頼と会話は外部に送信され、利用料金が発生する場合があります。";
  const readme = `# Hagent · ${ui} / ${service}

${notes}

1. 依存関係が未導入の場合は \`npm install --ignore-scripts\` を実行します。
2. \`npm run doctor\` で読み込みと設定を確認します。認証やモデルの利用可否は検査しません。
3. \`${command}\` で起動します。${ui === "web" ? "表示された非公開リンクを開き、Ctrl+C で終了します。リンクは共有しないでください。" : service === "demo" ? "引数を省略すると Hello を送ります。" : "依頼文の引数が必要です。"}

既存環境の更新後は \`npm ls @hagent/core\` で Core の解決先を確認できます。異なる版が混在する場合は [互換性一覧](https://oz-coden.github.io/Hagent/) と各パッケージの依存範囲を確認してください。

app.mjs で Provider、Tool、実行上限を変更できます。初期構成に Shell と永続化はありません。Tool を追加する場合は結果を使って回答するためのターンも確保してください。
`;
  return { dependencies, app, env, readme, command };
}

const help = `create-hagent [new-directory] [--interface cli|web|direct] [--provider demo|openai|gemini|openrouter]
Defaults: my-agent, cli, demo. Existing directories are never overwritten.
--dry-run      Show the plan without writing or installing
--no-install   Generate files without installing application dependencies
--help         Show this help`;

/** Local builds can supply packed archives in place of registry versions. */
export async function create(
  args: string[],
  prepare?: (
    directory: string,
    dependencies: Record<string, string>,
  ) => Promise<void>,
) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      interface: { type: "string", default: "cli" },
      provider: { type: "string", default: "demo" },
      "no-install": { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  if (values.help) return console.log(help);
  if (positionals.length > 1) throw Error(help);
  const directory = resolve(positionals[0] ?? "my-agent");
  const project = starter({
    interface: values.interface as Interface,
    provider: values.provider as Provider,
  });
  console.log(
    JSON.stringify(
      {
        directory,
        interface: values.interface,
        provider: values.provider,
        dependencies: project.dependencies,
        source: prepare ? "local" : "npm",
        install: !values["no-install"],
      },
      null,
      2,
    ),
  );
  if (values["dry-run"]) return;
  mkdirSync(directory, { mode: 0o700 });
  await prepare?.(directory, project.dependencies);
  const node = project.env
    ? "node --env-file-if-exists=.env app.mjs"
    : "node app.mjs";
  const files = {
    "package.json":
      JSON.stringify(
        {
          name: "hagent-app",
          private: true,
          type: "module",
          engines: { node: "^24.24.0 || ^26.15.0" },
          scripts: { start: node, doctor: node + " --doctor" },
          dependencies: project.dependencies,
        },
        null,
        2,
      ) + "\n",
    "app.mjs": project.app,
    "README.md": project.readme,
    ".gitignore": "node_modules/\n.env*\n!.env.example\n" + (prepare ? "!vendor/*.tgz\n" : ""),
    ...(project.env && { ".env.example": project.env }),
  };
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(directory, name), text, { flag: "wx" });
  if (!values["no-install"]) {
    const install = [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--workspaces=false",
    ];
    const npm = process.env.npm_execpath?.endsWith("npm-cli.js")
      ? process.env.npm_execpath
      : undefined;
    const result = spawnSync(
      npm ? process.execPath : "npm",
      npm ? [npm, ...install] : install,
      {
        cwd: directory,
        stdio: "inherit",
        shell: !npm && process.platform === "win32",
      },
    );
    if (result.status !== 0)
      throw Error(
        "Installation failed. Retry npm install --ignore-scripts inside the generated directory.",
      );
  }
  console.log("Project: " + directory);
  if (values["no-install"]) console.log("npm install --ignore-scripts");
  if (project.env)
    console.log(
      "Copy .env.example to .env and fill in the model and key. Requests can incur charges.",
    );
  console.log("npm run doctor\n" + project.command);
}
