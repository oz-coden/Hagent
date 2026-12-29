# Hagent

TypeScript でエージェントを組み立てるためのライブラリ群です。モデルと実行ループだけを使うことも、CLI や Web、ホストでのコマンド実行、Agent Skills、永続化、会計、長期記憶を加えることもできます。利用アプリケーションが選んだ機能だけを接続します。

[パッケージ互換性](https://oz-coden.github.io/Hagent/) · [設計と機能の範囲](docs/design.md) · [Core の契約](packages/core/src/index.ts) · [CLI ホストの実装](examples/develop.mjs) · [MIT](LICENSE)

## 最初のアプリを作る

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系と npm を用意し、リポジトリのルートで実行します。

```sh
npm run setup -- ../my-agent
cd ../my-agent
npm start -- "Hello"
```

`Demo: Hello` と返れば成功です。初期設定は API キー不要のローカルデモで、Shell は有効になりません。ブラウザで試す場合は `npm run setup -- ../my-web --interface web` で生成し、生成先で `npm start` を実行します。

**[目的別の組み合わせと導入手順](docs/getting-started.md)** · [セットアップのオプション](packages/create/README.md)

## はじめに

ホストは Hagent を呼び出すアプリケーションです。モデルとの通信を担当する Provider と、モデルから呼べる関数（Tool）をホストが選び、Core の `run` に渡します。Web や Discord などの画面・接続先は必要な場合だけ追加します。

- API キーを使わずに動作を確認するには、[ローカルのサンプル](examples/direct.mjs) を下記の手順で実行します。
- 自分のアプリからモデルを呼ぶには、[Core](packages/core/README.md) と [OpenAI](packages/provider-openai/README.md)、[OpenRouter](packages/provider-openrouter/README.md)、[Gemini](packages/provider-gemini/README.md) のいずれかを組み合わせます。
- 定期実行だけなら [Scheduler](packages/scheduler/README.md) を単独で使えます。

## npm からの導入

main の説明には公開前のパッケージや機能も含まれます。[互換性一覧](https://oz-coden.github.io/Hagent/) で公開版を確認できます。現在のソースから試す場合は上記の setup またはリポジトリのビルド手順を使用してください。

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。まずは空のディレクトリで Core をインストールします。

```sh
npm init -y
npm install @hagent/core
```

次のコードを `hello.mjs` に保存し、同じディレクトリで `node hello.mjs` を実行してください。固定の応答を返す Provider を使うので、API キーは不要です。

```js
import { run } from "@hagent/core";

const provider = {
  capabilities: { streaming: false, tools: false },
  async generate() { return { text: "OK" }; },
};
const result = await run("確認", { provider, model: "local", maxTurns: 1 });
console.log(result.status, result.text);
```

`completed OK` と表示されれば成功です。実際に  OpenAI のモデルで実行するアプリでは次の組み合わせを使います。

```sh
npm install @hagent/core @hagent/provider-openai
```

各パッケージは独立してバージョンを管理します。0.x 系では同じマイナー内のパッチ更新で後方互換性を保ちます。マイナー更新時は各パッケージの対応範囲を確認してください。[配布物の検証と公開手順](docs/release.md)

## リポジトリのサンプルを試す

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系と npm を使います。[リポジトリ](https://github.com/oz-coden/Hagent) を取得し、ルートで以下を実行します。依存パッケージの取得には通信が必要です。

```sh
npm ci --ignore-scripts
npm run build
node examples/direct.mjs
npm run cli -- --help
```

[直接実行の例](examples/direct.mjs) は自作 Provider と Tool を Core に渡して `HELLO` を返します。実際にファイルを編集する合成通信のデモは、Ubuntu で `node --test tests/host.test.mjs` を実行してください。ローカルの模擬サーバーが Skill の読み込みとコマンドの実行を要求し、一時ディレクトリ内に関数を作ってテストします。API キーは不要です。

## 会話と定期実行

- [Scheduler](packages/scheduler) は単体でタイマーと定期実行を管理します。[Turns](packages/turns) は Agent の再開予約と累積上限を扱います。
- [Discord Interface](packages/interface-discord) は既存の discord.js Client に接続します。[接続例](examples/discord.mjs) は単一利用者の設定で、定型通知の配信にモデルを使いません。
- [Web](packages/interface-web) と [CLI](packages/interface-cli) は一時チャット、追加指示、画像入力に対応します。CLI の単発実行では --temporary、--image、--vision-model を利用できます。画像対応は選択したモデルに依存します。

## ブラウザから依頼する

ビルド後、信頼できる POSIX ホストで `npm run web` を実行し、端末のリンクをブラウザで開きます。**リンクは秘密にしてください。** [オフラインデモ](examples/web.mjs) は入力内容にかかわらず、合成 Provider が指定した固定コマンドを既存の Shell で実行します。

1. 新しい会話で「2倍にする関数を作って」と送信します。進捗と Shell の結果を開き、sample.mjs を確認します。
2. 同じ会話で「二乗する関数も作って」と送信します。実行中のテキスト送信は同じタスクの次のモデル要求に反映します。
3. タブを閉じた場合は同じリンクから会話を選びます。Ctrl+C でホストを停止します。ファイルは起動時に表示した一時ディレクトリに残ります。

実際の開発には `serveWeb` の agent で対象の Provider、モデルと、必要なら `shell({cwd})` を返します。CLI と同じく Shell はホスト上で任意のコマンドを実行できます。ファイルの公開範囲はホストが `publish` で指定します。

[組み合わせ例](examples/combined.mjs) は任意の Provider を受け取る別のホストです。会話、会計、記憶を SQLite の別領域に保存し、日別とタスク別にモデル要求の回数を制限します。[設計と復旧の境界](docs/design.md) も参照してください。

### Ubuntu VM で Web から開発を依頼する

[開発用ホスト](examples/web-develop.mjs) は OpenAI Responses と Shell を組み合わせます。**依頼を送ると外部 API の料金が発生し得ます。モデルは実行ユーザーの権限で任意のコマンドを確認なしで実行できます。** 信頼できる利用者 1 人の専用 VM と非特権ユーザーを使ってください。依頼、完了した会話、コマンド出力などがモデルに送られます。

1. VM に上記の Node.js と npm、Git、作業に必要なツールを用意します。Hagent のルートで `npm ci --ignore-scripts`、`npm run build` を実行します。
2. VM の非公開の Bash 端末で次を実行します。ストリーミングと関数呼び出しに対応する Responses のモデル ID と、編集対象の既存ディレクトリを指定します。

```bash
read -rp 'Model ID: ' model
read -rp 'Project directory: ' project
read -rsp 'OpenAI API key: ' key && echo
OPENAI_API_KEY="$key" npm run web:dev -- --model "$model" --cwd "$project"
unset key
```

3. 手元の端末で接続先を置き換え、SSH 転送を開始します。VM の Web ポートを外部に公開する必要はありません。

```bash
ssh -N -T -o ExitOnForwardFailure=yes -L 127.0.0.1:8787:127.0.0.1:8787 user@vm
```

4. VM に表示された `http://127.0.0.1:8787/#…` を鍵も含めて手元のブラウザで開きます。リンクを知る人は Shell を利用できるため、ログや共有先に残さないでください。ポートを変更する場合は起動時の `--port` と転送元・転送先を揃えます。ホストを起動したままなら、転送を再接続して同じリンクから戻れます。
5. まず「Git の状態とテスト方法を調べて」と依頼し、実行結果を確認します。VM 側の Ctrl+C で終了します。会話はメモリ上だけに保持し、作業先のファイル変更は残ります。

1 タスクにつきモデル要求 12 回、Tool 実行 30 回、5 分が上限です。Shell に渡す環境変数は PATH、HOME、LANG に絞っています。作業ディレクトリは開始位置で、同一ユーザーの他のファイルや秘密を隔離しません。ホストで公開する成果物を選ぶ場合は [publish の使い方](packages/interface-web/README.md) を参照してください。

## CLI で開発を依頼する

**外部 API は課金される場合があります。** 依頼、履歴、システム指示、Tool 定義、読み込んだ資料やコマンド出力が選択したサービスに送られます。モデルは利用アカウントでストリーミングと関数呼び出しに対応するものを指定してください。

| `--provider` | 鍵の環境変数 | 接続先とモデル指定 |
| --- | --- | --- |
| `openai` | `OPENAI_API_KEY` | [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/)、モデル ID |
| `openai-responses` | `OPENAI_API_KEY` | [Responses](https://developers.openai.com/api/docs/guides/streaming-responses)、モデル ID |
| `openrouter` | `OPENROUTER_API_KEY` | [Chat Completions](https://openrouter.ai/docs/api_reference/streaming)、提供元を含むモデル ID |
| `gemini` | `GEMINI_API_KEY` | [streamGenerateContent](https://ai.google.dev/api/generate-content)、モデル ID |

Bash で OpenAI を使う場合の例です。下の例の `--provider openai` を `--provider openai-responses` に変更すると、同じ鍵で Responses API を利用できます。最初の依頼ではホストを操作できません。

```bash
read -rsp 'API key: ' OPENAI_API_KEY && echo
export OPENAI_API_KEY
read -rp 'Model ID: ' MODEL
npm run cli -- --provider openai --model "$MODEL" 'Node.jsで境界値テストを書く例を示して'
```

一覧・検索・テキストの読み取りだけを許可するには、`--files` に作業ディレクトリを指定します。ファイルの作成・置換・編集とディレクトリ作成には `--write-files` を追加します。移動と削除はライブラリの [fileTools](packages/tool-files/README.md) から個別に許可できます。読み取った内容はモデルに渡るため、作業領域から秘密情報を除いてください。

```bash
npm run cli -- --provider openai --model "$MODEL" --files ./docs '設計資料から導入手順を要約して'
```

[MCP クライアント](packages/mcp-client/README.md) は `--mcp FILE` ごとに 1 サーバーへ接続します。例えば、次の設定を作業領域外の信頼できるファイルに保存し、`--mcp "$HOME/docs-mcp.json"` を加えます。接続先、ツール名、ポートは利用するサーバーに合わせてください。この例ではモデルに `docs__search` だけを提供します。

```json
{
  "namespace": "docs",
  "transport": { "type": "http", "url": "http://127.0.0.1:8080/mcp" },
  "allow": [{ "name": "docs.search", "as": "search" }]
}
```

`transport` に `{"type":"stdio","command":"node","args":["/opt/tools/server.mjs"]}` を指定するとローカルプロセスを起動します。設定ファイルをモデルから変更できない場所に置いてください。MCP サーバーと Shell は `--files` の範囲に制限されません。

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
- [Agent Skills](https://agentskills.io/specification) は `--skills DIR` 直下の `名前/SKILL.md` を検出します。`--skill 名前` は繰り返し可能で、指定時は選択したディレクトリだけを検査し、省略時は全件を検査します。指定した名前が見つからない場合や対象のメタデータが不正な場合は停止します。最初は名前と説明を渡し、モデルが `read_skill` で本文や相対パスの資料を要求します。選択したディレクトリ内の読み取り可能なファイルは参照対象です。信頼できる資料だけを置いてください。`allowed-tools` は権限を付与しません。

## ライブラリから使う

次の例はリポジトリのルートでビルドした後に ESM として実行します。環境変数 `GEMINI_API_KEY` と `MODEL` に Gemini の API キーとモデル ID を指定してください。外部へ送信するため料金が発生する場合があります。CLI に依存せず、Tool の採否や実行前の許可をアプリで決められます。

```js
import { run } from "@hagent/core";
import { gemini } from "@hagent/provider-gemini";
import { discoverSkills, skillTool } from "@hagent/skills";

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

正常完了した場合だけ、同じ設定の次の依頼に `history: result.messages` を渡すと会話を継続できます。中断した一連の Tool 呼び出しは履歴に含まれない場合があります。副作用は個別に確認してください。Core の回数上限は未指定時に無制限です。`onEvent` は同期の観測用で、例外を投げない関数を使います。`usage` はモデル要求ごとの最終報告値で、未報告は `undefined` です。原価は推定しません。

| パッケージ | 公開機能 |
| --- | --- |
| [`@hagent/create`](packages/create/README.md) | 入口と Provider を選んで編集可能なアプリを生成。 |
| [`@hagent/core`](packages/core/README.md) | `run`、Provider・Tool・履歴・イベントの型。Tool の引数は同期 JSON Schema（draft-07 のオブジェクト）で検証します。 |
| [`@hagent/provider-openai`](packages/provider-openai/README.md)、[`@hagent/provider-openrouter`](packages/provider-openrouter/README.md)、[`@hagent/provider-gemini`](packages/provider-gemini/README.md) | `openai`、`openaiResponses`、`openrouter`、`gemini`。各関数に `{ apiKey, fetch? }` を渡します。HTTP と SSE の共通実装 [`@hagent/provider-http`](packages/provider-http/README.md) は依存として導入されます。 |
| [`@hagent/interface-cli`](packages/interface-cli/README.md) | `cli(prompt, options, terminal?)` と継続会話用の `session`。任意の Provider を使い、出力先を差し替えられます。 |
| [`@hagent/tool-files`](packages/tool-files/README.md) | `await fileTools({ root, operations, authorize, limits })`。相対パスでテキストを操作します。既定は一覧・読み取り・検索です。 |
| [`@hagent/mcp-client`](packages/mcp-client/README.md) | `await connectMcp({ transport })`。stdio または Streamable HTTP の接続から、許可した Tool を取り出します。 |
| [`@hagent/tool-shell`](packages/tool-shell/README.md) | `shell({ cwd, executable, env, timeoutMs, maxBytes })`。省略時の環境は親プロセスを継承します。 |
| [`@hagent/skills`](packages/skills/README.md) | `discoverSkills(directory, names?)`、`skill.read(path?)`、`skillTool`。対象名の配列を指定できます。 |
| [`@hagent/interface-web`](packages/interface-web/README.md) | `serveWeb` でブラウザから会話・タスクを操作。 |
| [`@hagent/storage-sqlite`](packages/storage-sqlite/README.md) | `sqlite` で JSON データをローカルに永続化。 |
| [`@hagent/accounting`](packages/accounting/README.md) | `accounting` で利用実績を記録。`createBudget` で実行前の予約と実行後の精算を管理。 |
| [`@hagent/moderation`](packages/moderation/README.md) | `moderateText` でテキスト入出力を検査し、許可された回答だけを返す。分類器と判定規則を選択可能。 |
| [`@hagent/metrics`](packages/metrics/README.md) | Tool・モデル・検索先の試行結果を選択した単位で集計。履歴と SQLite 保存は任意。 |
| [`@hagent/memory`](packages/memory/README.md) | `memory` と `memoryTools` で長期記憶を利用。任意の `memoryContext` で参照と回答後の抽出を構成。 |
| [`@hagent/interface-discord`](packages/interface-discord/README.md) | `createDiscordInterface` で既存の Client に接続。`toolCommand` はモデルを使わずに Tool を実行。 |
| [`@hagent/scheduler`](packages/scheduler/README.md) | `scheduler` で任意の処理を予約。モデルや永続化は任意。 |
| [`@hagent/turns`](packages/turns/README.md) | `turn` と `advance` で再開時の上限と履歴を管理。`scheduleTools` は許可した予約操作を公開。 |
| [`@hagent/cache`](packages/cache/README.md) | `createCache` で範囲別の一時保存、強制更新、同時取得の共有を管理。 |
| [`@hagent/fallback`](packages/fallback/README.md) | `createFallback` で候補の順番と切り替え条件を指定。 |
| [`@hagent/tool-web-search`](packages/tool-web-search/README.md) | `webSearch` に Tavily、Brave、Exa または独自の検索処理を接続。 |
| [`@hagent/tool-web-fetch`](packages/tool-web-fetch/README.md) | `webFetch` で静的ページを取得し、保存した本文を範囲指定で参照。 |
| [`@hagent/delivery`](packages/delivery/README.md) | 送信前の再認可、宛先別の配送履歴、結果不明時の照合・再送管理。[構成例](examples/delivery.mjs) |
| [`@hagent/limits`](packages/limits/README.md) | 複数の利用枠、レート制限、予約枠と待機列をまとめて管理。[構成例](examples/limits.mjs) |
| [`@hagent/tool-control`](packages/tool-control/README.md) | 操作の重複防止、資源別の同時実行制限、結果不明時の照合。 |
| [`@hagent/tool-weather`](packages/tool-weather/README.md) | `weather` に WeatherAPI、Open-Meteo または独自の予報取得処理を接続。 |
| [`@hagent/sandbox`](packages/sandbox/README.md) | `execute` と `programs` でホストが提供する隔離環境を利用。 |
| [`@hagent/sandbox-quickjs`](packages/sandbox-quickjs/README.md) | JavaScript・型消去可能な TypeScript の単発 Worker。Program は JavaScript 専用。 |
| [`@hagent/sandbox-manager`](packages/sandbox-manager/README.md) | Linux の隔離、実行枠、期限、プロセス回収を管理。 |

Provider の対応範囲はテキスト、単一候補、関数呼び出し、ストリーミング、使用量です。能力表示はアダプターの機能で、個別モデルの対応状況は取得しません。Gemini は完全な関数引数を受け取り、部分引数モードには対応しません。未完了の応答から Tool は実行しません。

追加ヘッダー、接続先、temperature、maxOutputTokens、各社固有の parameters は [Provider の共通設定](packages/provider-http/README.md) を参照してください。[OpenRouter](packages/provider-openrouter/README.md) のルーティングは `openrouter({ apiKey, provider: { zdr: true } })` のように指定できます。

HTTP エラーには接続先のホスト名、ステータス、分類、取得できた場合は `x-request-id` を含めます。エラー本文は表示しません。

### OpenAI の API を選ぶ

独立したテキストをまとめて処理する場合は、[OpenAI Batch API の使い方](packages/provider-openai/README.md#batch-api-でまとめて処理する)を参照してください。`openaiBatch` で依頼を送信し、保存したジョブ ID から後で結果を取得できます。

`openai({ apiKey })` は Chat Completions、`openaiResponses({ apiKey })` は Responses を使用します。次は外部 API に接続し、料金が発生し得る例です。

```js
import { run } from "@hagent/core";
import { openaiResponses } from "@hagent/provider-openai";

const options = {
  provider: openaiResponses({ apiKey: process.env.OPENAI_API_KEY }),
  model: process.env.MODEL,
  maxTurns: 3,
};
const first = await run("二分探索の前提を一つ挙げて", options);
if (first.status === "completed") {
  const next = await run("その前提を満たさない例は？", {
    ...options, history: first.messages,
  });
  console.log(next.status, next.text);
}
```

Responses は `store: false` で動作します。ホストは同じモデルと API で `result.messages` をそのまま引き継いでください。Provider は暗号化された推論項目やメッセージの `phase` を含む出力順を保ち、Tool の結果を対応する `call_id` に結び付けます。履歴には送信した資料や実行結果も含まれ得ます。保存・再送の範囲と、長い履歴による入力トークンの増加に注意してください。

ストリーミング中の本文は暫定表示です。関数引数は `response.completed` の確定した出力から取り出します。応答の途中切断、失敗、未完了の場合はその応答の Tool を実行しません。任意引数を維持するために関数定義には `strict: false` を指定し、Core が実行前に検証します。

### Tool の引数定義

`parameters` には同期 JSON Schema draft-07 のオブジェクトを指定します。Core は Ajv 8 と [ajv-formats](https://ajv.js.org/guide/formats.html) の full モードを使用します。

- `date`、`date-time`、`email`、`uri` などの既知の `format` は値を検証します。`properties` と `patternProperties` が同じキーに一致した場合は両方の制約を適用します。
- 非同期スキーマは登録できません。Ajv がコンパイルする範囲に未知の `format` やキーワード、解決できない参照がある場合も登録に失敗します。`definitions` 内の未参照の定義は検査されないことがあります。外部スキーマの自動取得は行いません。ホストは信頼できる Tool 定義を渡してください。
- 各社の API が受理するスキーマの範囲はモデルや API によって異なります。Provider は定義を各社の形式に包んで送信します。

## 検証

Ubuntu で `npm run check` を実行すると、型検査とビルド、合成通信・実プロセスを使う自動テスト、npm アーカイブの別環境への導入、外部 TypeScript プロジェクトでの型検査（`strict: true`、`types: []`、`skipLibCheck: false`）と直接実行を確認します。全パッケージをそれぞれ宣言した依存先と一緒に別ディレクトリへ導入し、公開エントリーポイントを確認します。

ビルド後の `npm run test:browser` はインストール済みの Google Chrome を使い、タブを閉じている間の Shell 実行、再接続、追加指示、成果物のダウンロードと取消を検証します。Chromium を使う場合は `CHROME_PATH` に実行ファイルの絶対パスを指定してください。CI は Node.js 24 と 26 で両方の手順を実行します。実サービスへの推論要求は送りません。

## サービスの切り替えと一時保存

[Fallback](packages/fallback) と [Cache](packages/cache) はそれぞれ単独で導入できます。[組み合わせ例](examples/lookup.mjs) は模擬検索に利用枠を設定し、キャッシュの強制更新時に別サービスへ切り替えます。ビルド後に `node examples/lookup.mjs` で実行できます。

## 外部情報の取得

[Web Search](packages/tool-web-search) は Tavily・Brave・Exa を共通の検索 Tool に接続します。[Web Fetch](packages/tool-web-fetch) で静的ページを抽出し、[Weather](packages/tool-weather) で天気を取得できます。[検索とページ取得の構成例](examples/web-tools.mjs) はサービスごとの要求回数、429 応答時の切り替え、権限範囲ごとのキャッシュを組み合わせます。利用者が指定した URL と検索結果の URL だけを許可し、転送先にも同じ制限を適用します。会話ごとにインスタンスを破棄し、利用枠はホストで共有してください。

## 隔離環境と条件付きの自動化

[Sandbox](packages/sandbox) はホストが用意した管理サービスや独自 Runtime に接続します。標準の管理サービスは JavaScript を受け付けます。通常の単発実行では管理サービスの `extraLanguages` で許可した場合に限り、型消去可能な TypeScript または Lua も選択できます。TypeScript は型検査を行わず QuickJS で実行します。Lua は別の Worker を使用します。Program は JavaScript 専用です。

[定期予報の例](examples/scheduled-program.mjs) は Scheduler に forecast ハンドラーを登録します。ホストが `clock.schedule({ type: "forecast", cron: "0 7 * * *", timezone: "Asia/Tokyo", data: { city: "Yokohama" }, overlap: "skip" })` を設定すると、毎朝 7 時に天気を確認します。降水確率が 50% 以上で当日分が未通知のときだけ、ホストが提供した推論と通知を呼びます。再起動後も状態を維持するには Scheduler と Program の両方に保存先を指定してください。

Linux の systemd ユーザーセッション、cgroup v2 と Bubblewrap が利用できる場合は、リポジトリ直下の `npm run sandbox:setup` で公式の管理サービスを検査・登録・起動できます。[導入条件と停止手順](packages/sandbox-manager/README.md)を確認してください。Shell と Sandbox の公開範囲は個別に設定します。

対応する QuickJS 管理サービスを用意したホストでは、ビルド後に `node examples/check-sandbox.mjs /run/example/sandbox.sock` を実行して接続を確認できます。パスはホストの設定に合わせてください。実際の Worker と模擬の天気・推論・通知を使い、通常実行の初期化、Program の呼び出しと重複通知の抑制を確認します。OS の隔離設定は別途検証してください。

[Discord Bot の移行確認](docs/discord-migration.md) では、定期通知の組み立て、天気データの形式変換、送信途中の停止と切り戻しを扱います。

## ログイン付き Web のローカル例

[起動例](examples/web-login.mjs) は入力をそのまま返す合成 Provider と SQLite を使います。ビルド後、Bash で次を実行します。Pepper は DB と分けてホームディレクトリに保存します。初回のみ Owner のパスワードを設定します。

```bash
umask 077
node -e 'const fs=require("node:fs"), path=process.env.HOME+"/.hagent-pepper"; if(!fs.existsSync(path)) fs.writeFileSync(path,crypto.randomBytes(32).toString("hex"),{flag:"wx",mode:0o600})'
export HAGENT_PEPPER="$(cat "$HOME/.hagent-pepper")"
read -rsp 'Owner password: ' HAGENT_OWNER_PASSWORD && echo
HAGENT_OWNER_PASSWORD="$HAGENT_OWNER_PASSWORD" node examples/web-login.mjs
unset HAGENT_OWNER_PASSWORD
```

表示された URL で owner と指定したパスワードを入力します。再起動は同じ作業ディレクトリで `export HAGENT_PEPPER="$(cat "$HOME/.hagent-pepper")"` を実行し、 `node examples/web-login.mjs` を実行します。既定の保存先は web-login.sqlite です。複数利用者、旧会話の移行、HTTPS 経由の利用条件は [Web の認証設定](packages/interface-web/README.md) を参照してください。

この起動例の Owner はサイドバーから[管理画面](packages/interface-web/README.md#管理画面)を開けます。一般利用者を追加するときは「ロール」で「チャットを利用」を許可したロールを作成し、「利用者」で対象者に割り当ててください。合成 Provider は利用量と原価を報告しないため、要求回数以外は未確定として表示されます。

サイドバーの「＋ グループ」で階層を作り、モデルに Uppercase を指定すると、そのグループ内の新しい会話では英字を大文字に変換して返します。「モデル・実行設定」で維持を選ばずに Echo を選ぶと、次の依頼だけ元の表記を保ちます。[グループとプリセットの接続方法](packages/interface-web/README.md#チャットグループとプリセット)も参照してください。

## Discord・Web・CLI の連携

[複数インターフェースの構成例](examples/linked.mjs) は、ログイン済みの Web 利用者と Discord で確認した ID を関連付け、個人指示、モデル選択、プリセットと累積利用量を共有します。共有は任意です。Discord の会話履歴やサーバーの記憶は自動共有しません。例では個人指示を使う Discord 応答を DM と本人限定の要求に絞っています。ホストは Discord クライアント、コマンド登録、各対象の権限確認、モデルと会計の設定を用意します。CLI には accounts.login で取得したセッションを渡し、利用後に close を呼びます。
