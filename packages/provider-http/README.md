# @hargeness/provider-http

公式 Provider が共用する HTTP・SSE 処理です。独自の Chat Completions 互換 Provider にも利用できます。

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で ESM として利用します。npm 公開後の導入コマンドは `npm install @hargeness/provider-http` です。

```js
import { chat } from "@hargeness/provider-http";

export function compatible(apiKey, endpoint) {
  return chat({ apiKey }, endpoint);
}
```

endpoint には信頼する HTTPS の完全な URL を渡してください。実行時に Bearer 認証で鍵が送られます。任意の第3引数は `{ streamUsage, reasoningDetails }` です。`streamUsage` は既定で true で、使用量を要求します。false で stream_options を省略します。`reasoningDetails` は既定で false です。対応する接続先で true にすると reasoning_details を保存し、後続の要求に含めます。通常の導入では各社の Provider を直接利用できます。

[公開前のビルド手順と組み合わせ例](https://github.com/oz-coden/Hargeness#readme)
