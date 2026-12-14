# Hargeness

TypeScript でエージェントを組み立てるためのライブラリ群です。モデルと実行ループだけを使うことも、CLI、ホストでのコマンド実行、Agent Skills を加えることもできます。利用アプリケーションが選んだ機能だけを接続します。

[製品仕様・設計・ロードマップ](docs/design.md) · [Core の契約](packages/core/src/index.ts) · [CLI ホストの実装](examples/develop.mjs) · [MIT](LICENSE)

## 通信なしで試す

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系と npm を使います。npm 公開前のため、リポジトリのルートでビルドします。

```sh
npm ci --ignore-scripts
npm run build
node examples/direct.mjs
npm run cli -- --help
```

[直接実行の例](examples/direct.mjs) は自作 Provider と Tool を Core に渡して `HELLO` を返します。実際にファイルを編集する合成通信のデモは、Ubuntu で `node --test tests/host.test.mjs` を実行してください。ローカルの模擬サーバーが Skill の読み込みとコマンドの実行を要求し、一時ディレクトリ内に関数を作ってテストします。API キーは不要です。

## CLI で開発を依頼する

**外部 API は課金される場合があります。** 依頼、履歴、システム指示、Tool 定義、読み込んだ資料やコマンド出力が選択したサービスに送られます。モデルは利用アカウントでストリーミングと関数呼び出しに対応するものを指定してください。

| `--provider` | 鍵の環境変数 | 接続先とモデル指定 |
| --- | --- | --- |
| `openai` | `OPENAI_API_KEY` | [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/)、モデル ID |
| `openrouter` | `OPENROUTER_API_KEY` | [Chat Completions](https://openrouter.ai/docs/api_reference/streaming)、提供元を含むモデル ID |
| `gemini` | `GEMINI_API_KEY` | [streamGenerateContent](https://ai.google.dev/api/generate-content)、モデル ID |

Bash で OpenAI を使う場合の例です。最初の依頼ではホストを操作できません。

```bash
read -rsp 'API key: ' OPENAI_API_KEY && echo
export OPENAI_API_KEY
read -rp 'Model ID: ' MODEL
npm run cli -- --provider openai --model "$MODEL" 'Node.jsで境界値テストを書く例を示して'
```

**`--shell` は任意のコマンドを確認なしで実行する権限です。** 信頼できる専用 VM と実行ユーザーで使ってください。`--cwd` は開始位置で、アクセス範囲を制限しません。実行ユーザーが読み書きできる他のファイルやネットワークも対象になり得ます。次の例では、作業対象のパスを入力してから実行します。

```bash
read -rp 'Project directory: ' PROJECT
npm run cli -- --provider openai --model "$MODEL" \
  --shell --cwd "$PROJECT" --max-turns 12 --timeout-ms 300000 \
  --skills examples/skills --skill review-tests \
  '既存テストを調べ、足りない境界値テストを追加して実行し、差分と結果を報告して'
unset OPENAI_API_KEY
```

- 1 回の起動で 1 件を処理します。モデル本文は標準出力、Tool 名とエラーは標準エラーに出ます。終了コードは完了 0、失敗 1、回数上限 2、取消・期限切れ 130 です。Ctrl+C で取り消せます。完了はモデルが回答を返したことを示します。作業結果は差分とテストで確認してください。
- `--system` でシステム指示を置換できます。モデル要求は既定 20 回、Tool 実行は 30 回で、`--max-turns` と `--max-calls` で変更できます。最終ターンの Tool も実行され得ます。Run 全体の `--timeout-ms` は既定 0（無期限）です。
- Shell は POSIX 用です。各コマンドは独立した `/bin/sh -c` で、対話入力はありません。ファイル変更は残ります。終了コード、シグナル、タイムアウト、標準出力・標準エラー、切り詰めの有無を JSON で返します。`--shell-timeout-ms` は既定 120000（0 で無期限）、`--max-bytes` は各出力 65536 バイトです。取消時はプロセスグループを停止します。離脱した子プロセスや外部ジョブには及びません。CLI 例は上記 3 種の鍵を子の環境変数から除きますが、ホストの秘密を隔離する機能はありません。
- [Agent Skills](https://agentskills.io/specification) は `--skills DIR` 直下の `名前/SKILL.md` を検出します。`--skill 名前` は繰り返し可能で、省略時は全件を選びます。最初は名前と説明を渡し、モデルが `read_skill` で本文や相対パスの資料を要求します。選択したディレクトリ内の読み取り可能なファイルは参照対象です。信頼できる資料だけを置いてください。`allowed-tools` は権限を付与しません。

## ライブラリから使う

以下はビルド済みのワークスペースで動く ESM の例です。CLI に依存せず、Tool の採否や実行前の許可をアプリで決められます。

```js
import { run } from "@hargeness/core";
import { gemini } from "@hargeness/provider-gemini";
import { discoverSkills, skillTool } from "@hargeness/skills";

const skills = await discoverSkills("examples/skills");
const result = await run("レビューで確認する観点を教えて", {
  provider: gemini({ apiKey: process.env.GEMINI_API_KEY }),
  model: process.env.MODEL,
  tools: [skillTool(skills)],
  authorize: (call) => call.name === "read_skill",
  maxTurns: 5,
  maxCalls: 4,
  signal: AbortSignal.timeout(60000),
});
if (result.status === "completed") console.log(result.text);
else console.error(result.status, result.error?.message);
```

同じ設定の次の依頼に `history: result.messages` を渡すと会話を継続できます。中断した一連の Tool 呼び出しは履歴に含まれない場合があります。副作用は個別に確認してください。Core の回数上限は未指定時に無制限です。`onEvent` は同期の観測用で、例外を投げない関数を使います。`usage` はモデル要求ごとの最終報告値で、未報告は `undefined` です。原価は推定しません。

| パッケージ | 公開機能 |
| --- | --- |
| `@hargeness/core` | `run`、Provider・Tool・履歴・イベントの型。Tool の引数は同期 JSON Schema（draft-07 のオブジェクト）で検証します。 |
| `@hargeness/provider-openai`、`@hargeness/provider-openrouter`、`@hargeness/provider-gemini` | `openai`、`openrouter`、`gemini`。各関数に `{ apiKey, fetch? }` を渡します。HTTP と SSE の共通実装 `@hargeness/provider-http` は依存として導入されます。 |
| `@hargeness/interface-cli` | `cli(prompt, options, terminal?)`。任意の Provider を使い、出力先を差し替えられます。 |
| `@hargeness/tool-shell` | `shell({ cwd, executable, env, timeoutMs, maxBytes })`。省略時の環境は親プロセスを継承します。 |
| `@hargeness/skills` | `discoverSkills`、`skill.read(path?)`、`skillTool`。検出後にホストが配列を絞り込めます。 |

Provider の対応範囲はテキスト、単一候補、関数呼び出し、ストリーミング、使用量です。能力表示はアダプターの機能で、個別モデルの対応状況は取得しません。Gemini は完全な関数引数を受け取り、部分引数モードには対応しません。未完了の応答から Tool は実行しません。

## 検証

Ubuntu で `npm run check` を実行すると、型検査とビルド、合成通信・実プロセスを使う自動テスト、npm アーカイブの別環境への導入と直接実行を確認します。CI は Node.js 24 と 26 で同じ手順を実行します。実サービスへの推論要求は送りません。
