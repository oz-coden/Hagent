# @hargeness/provider-openai

Responses API と Chat Completions に対応する Provider です。下の例は外部へ依頼を送信し、料金が発生する場合があります。

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で ESM として利用します。npm 公開後の導入コマンドは `npm install @hargeness/provider-openai @hargeness/core` です。

```js
import { run } from "@hargeness/core";
import { openaiResponses } from "@hargeness/provider-openai";

const apiKey = process.env.OPENAI_API_KEY;
const provider = openaiResponses({ apiKey });
const result = await run("こんにちは", { provider, model: process.env.MODEL, maxTurns: 1 });
console.log(result.status, result.text);
```

同じパッケージの `openai({ apiKey })` で Chat Completions を選べます。どちらにも独自の `fetch` を渡せます。

Responses は `store: false` で動作します。会話を続けるときは、暗号化された推論項目などを含む `result.messages` をそのまま `history` に渡します。

[公開前のビルド手順と組み合わせ例](https://github.com/oz-coden/Hargeness#readme)

## 生成設定

[共通設定](https://github.com/oz-coden/Hargeness/tree/main/packages/provider-http#provider-の設定)の headers、endpoint、temperature、maxOutputTokens、parameters を利用できます。maxOutputTokens は Chat Completions では max_completion_tokens、Responses では max_output_tokens です。Responses の store は false に固定されています。推論設定は対応するモデルで指定してください。

```js
import { openai, openaiResponses } from "@hargeness/provider-openai";

const chat = openai({ apiKey, parameters: { reasoning_effort: "low" } });
const responses = openaiResponses({
  apiKey, maxOutputTokens: 2048,
  parameters: { reasoning: { effort: "low" } }
});
```
