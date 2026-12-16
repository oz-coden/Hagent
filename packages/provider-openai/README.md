# @hagent/provider-openai

Responses API と Chat Completions に対応する Provider です。下の例は外部へ依頼を送信し、料金が発生する場合があります。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/provider-openai @hagent/core
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { openaiResponses } from '@hagent/provider-openai'; console.log(typeof openaiResponses)"
```

## 使用例

環境変数 `OPENAI_API_KEY` に API キー、`MODEL` に利用可能なモデル ID を指定します。

```js
import { run } from "@hagent/core";
import { openaiResponses } from "@hagent/provider-openai";

const apiKey = process.env.OPENAI_API_KEY;
const provider = openaiResponses({ apiKey });
const result = await run("こんにちは", { provider, model: process.env.MODEL, maxTurns: 1 });
console.log(result.status, result.text);
```

同じパッケージの `openai({ apiKey })` で Chat Completions を選べます。どちらにも独自の `fetch` を渡せます。

Responses は `store: false` で動作します。会話を続けるときは、暗号化された推論項目などを含む `result.messages` をそのまま `history` に渡します。

[ソースからのビルド手順と組み合わせ例](https://github.com/oz-coden/Hagent#readme)

## 生成設定

[共通設定](https://github.com/oz-coden/Hagent/tree/main/packages/provider-http#provider-の設定)の headers、endpoint、temperature、maxOutputTokens、parameters を利用できます。maxOutputTokens は Chat Completions では max_completion_tokens、Responses では max_output_tokens です。Responses の store は false に固定されています。推論設定は対応するモデルで指定してください。

以下は独立した設定例です。`apiKey` には環境変数 `OPENAI_API_KEY` の値を渡します。

```js
import { openai, openaiResponses } from "@hagent/provider-openai";

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("Missing OPENAI_API_KEY");
const chat = openai({ apiKey, parameters: { reasoning_effort: "low" } });
const responses = openaiResponses({
  apiKey, maxOutputTokens: 2048,
  parameters: { reasoning: { effort: "low" } }
});
```
