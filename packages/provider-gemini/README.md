# @hargeness/provider-gemini

Gemini streamGenerateContent に対応する Provider です。下の例は外部へ依頼を送信し、料金が発生する場合があります。

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で ESM として利用します。npm 公開後の導入コマンドは `npm install @hargeness/provider-gemini @hargeness/core` です。

```js
import { run } from "@hargeness/core";
import { gemini } from "@hargeness/provider-gemini";

const apiKey = process.env.GEMINI_API_KEY;
const provider = gemini({ apiKey });
const result = await run("こんにちは", { provider, model: process.env.MODEL, maxTurns: 1 });
console.log(result.status, result.text);
```

完全な関数引数を返すモデルを使用してください。継続時は署名を含む result.messages を history に渡します。 設定には独自の fetch を渡せます。

[公開前のビルド手順と組み合わせ例](https://github.com/oz-coden/Hargeness#readme)
