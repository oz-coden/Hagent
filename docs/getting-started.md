# Hagent の組み合わせガイド

## 最初のアプリを作る

Node.js 24.24 以上の 24 系または 26.15 以上の 26 系と npm が必要です。Hagent を取得し、リポジトリのルートで実行します。セットアップ中は npm から依存関係を取得します。

```sh
npm run setup -- ../my-agent
cd ../my-agent
npm run doctor
npm start -- "こんにちは"
```

`Demo: こんにちは` が表示されれば、入力から応答表示まで動いています。デモは入力をそのまま返します。生成先は新しいディレクトリを指定してください。既存のディレクトリには書き込みません。

### 入口と応答元を選ぶ

以下はそれぞれ独立した例です。すべてリポジトリのルートで実行します。

| 作りたいもの | セットアップコマンド | 生成先での使い方 |
| --- | --- | --- |
| API キー不要のブラウザ版 | `npm run setup -- ../demo-web --interface web` | `npm start` 後に表示されたリンクを開く |
| 端末から Gemini に依頼 | `npm run setup -- ../ask --interface cli --provider gemini` | 設定後に `npm start -- "依頼"` |
| OpenAI Responses を使う Web チャット | `npm run setup -- ../chat --interface web --provider openai` | 設定後に `npm start` |
| OpenRouter を呼ぶスクリプト | `npm run setup -- ../script --interface direct --provider openrouter` | 設定後に `npm start -- "依頼"` |

外部 Provider を選んだら、生成先の .env.example を .env にコピーし、HAGENT_MODEL に利用可能なモデル ID、対応するキーの欄に API キーを入力します。すでにプロセスにある環境変数が優先されます。キーや Web の起動リンクは共有しないでください。外部への依頼送信時には料金が発生することがあります。Web は単独利用向けで、停止するとメモリ上の会話は失われます。

`npm run setup -- --help` で引数を確認できます。コマンド末尾に `--dry-run` を付けると、ファイルを作らずに直接の依存関係を確認できます。生成に使う [@hagent/create](../packages/create) はアプリのソースを書き出します。生成後は app.mjs がアプリ本体です。生成したアプリにセットアップ用パッケージは不要です。[配布物・環境変数・オプションの詳細](../packages/create/README.md)

## 機能を足す

下表ではパッケージ名の `@hagent/` を省略しています。アプリで直接使うものを選び、ホストのコードで接続します。以下の拡張はセットアップが自動で追加する機能には含まれません。

| 目的 | 組み合わせ | 接続する場所・確認点 |
| --- | --- | --- |
| 最小のモデル呼び出し | [core](../packages/core) ＋ [provider-openai](../packages/provider-openai) / [provider-gemini](../packages/provider-gemini) / [provider-openrouter](../packages/provider-openrouter) のいずれか | run に provider と model を渡す。[provider-http](../packages/provider-http) は各アダプターの共通通信層 |
| テキストの一括処理 | [OpenAI Batch API](../packages/provider-openai/README.md#batch-api-でまとめて処理する) | ファイル ID とジョブ ID を保存し、後で回収する。[入出力検査の併用例](../examples/moderated-batch.mjs) |
| テキスト会話の入出力検査 | [moderation](../packages/moderation) ＋ 生成用の Provider | `moderateText` に分類器と判定規則を渡す。検査先と送信する履歴の範囲を確認 |
| 端末・ブラウザ・Discord | [interface-cli](../packages/interface-cli) / [interface-web](../packages/interface-web) / [interface-discord](../packages/interface-discord) | 同じモデル設定を各入口に渡す。[Discord](../examples/discord.mjs) では既存の Client と権限確認を接続 |
| ホスト設定とモデル選択 | [config](../packages/config) ＋ [model-registry](../packages/model-registry) | 設定の適用範囲と版を管理し、許可されたモデルを Workspace に渡す。どちらも単独で利用可能 |
| 指示と知識 | [instructions](../packages/instructions) ＋ [skills](../packages/skills) | 指示の優先順位と読み込みを許可する資料を設定。[CLI 例](../examples/develop.mjs) |
| 再起動後も会話や記憶を利用 | [storage-sqlite](../packages/storage-sqlite) ＋ [memory](../packages/memory) | [Web の保存例](../examples/combined.mjs)。会話履歴と Agent が検索する長期記憶を別々に保存 |
| 複数利用者・窓口間の共有 | [identity](../packages/identity) ＋ [scope](../packages/scope) | [連携例](../examples/linked.mjs)。本人の識別と読み書きの範囲を別々に設定 |
| 利用状況と予算管理 | [metrics](../packages/metrics) ＋ [accounting](../packages/accounting) | [計上例](../examples/combined.mjs)。回数の集計、価格、予約する予算を選ぶ |
| 混雑時の待機・二重実行防止 | [limits](../packages/limits) ＋ [tool-control](../packages/tool-control) | [実行枠](../examples/limits.mjs) と [配送制御](../examples/delivery.mjs)。利用者ごとの名前空間や副作用ごとの操作 ID を決める |
| Web 調査 | [tool-web-search](../packages/tool-web-search) ＋ [tool-web-fetch](../packages/tool-web-fetch) | [検索例](../examples/web-tools.mjs)。検索結果と本文取得を分離し、取得先を制限 |
| 重複する照会の削減・代替先の選択 | [cache](../packages/cache) ＋ [fallback](../packages/fallback) | [照会例](../examples/lookup.mjs)。キャッシュの共有範囲と代替先に渡せる情報を確認 |
| 決まった時刻の処理 | [scheduler](../packages/scheduler) 単体。Agent の再開には [turns](../packages/turns)、宛先別の配送には [delivery](../packages/delivery) | [予約例](../examples/reminders.mjs)。定型通知だけならモデルは不要 |
| 条件に応じた天気通知 | [tool-weather](../packages/tool-weather) ＋ scheduler ＋ [sandbox](../packages/sandbox) | [天気の例](../examples/scheduled-program.mjs)。ホストが予報取得・要約・通知の権限を設定 |
| 隔離された JavaScript | sandbox ＋ [sandbox-manager](../packages/sandbox-manager) ＋ [sandbox-quickjs](../packages/sandbox-quickjs) | Linux の前提を確認してリポジトリで `npm run sandbox:setup`。一般のアプリ生成とは独立 |
| ディレクトリ内の読み取り・検索・編集 | [tool-files](../packages/tool-files) | CLI の `--files DIR` で読み取り、`--write-files` で作成・編集も許可 |
| MCP サーバーの Tool を使う | [mcp-client](../packages/mcp-client) | [CLI の設定例](../README.md#cli-で開発を依頼する)。stdio と Streamable HTTP に対応 |
| 信頼済み環境でのコマンド実行 | [tool-shell](../packages/tool-shell) | [開発例](../examples/web-develop.mjs)。実行ユーザーの権限で動作し、cwd の外にもアクセスできる |

### 既存アプリに Tool を追加する例

関数呼び出しに対応する外部モデルを選び、生成先で `npm install @hagent/tool-weather` を実行します。app.mjs の agent 定義を次のように変更します。WeatherAPI のキーは環境変数で渡してください。

```js
import { weather, weatherApi } from "@hagent/tool-weather";

const agent = {
  provider,
  model,
  tools: [weather(weatherApi({ apiKey: process.env.WEATHERAPI_KEY, language: "ja" }))],
  maxTurns: 3,
  maxCalls: 2,
};
```

Tool の結果を読んでモデルが回答するには追加のターンが必要です。回数はこの例の設定です。地名や座標が天気サービスに送られます。アプリに追加した Tool は利用者や用途に応じて authorize で制限できます。

## 動かないとき

- **生成先が存在する**　別の新しい名前を指定します。生成済みの設定変更は app.mjs や .env を編集します。
- **依存関係の取得に失敗する**　生成先に package.json と vendor があれば、生成先で `npm install --ignore-scripts` を再試行します。リポジトリの依存関係が古い場合はルートで `npm ci --ignore-scripts` を実行します。
- **doctor は成功するが応答がない**　doctor は読み込みと必須設定だけを検査します。利用可能なモデル ID、API キー、接続先の利用枠を確認します。
- **新しい機能が npm に見つからない**　main と npm の公開時期は異なります。リポジトリ版の setup は選んだ構成の内部依存を vendor に同梱します。[互換性と公開手順](release.md)
