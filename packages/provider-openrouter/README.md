# @hagent/provider-openrouter

OpenRouter Chat Completions に対応する Provider です。下の例は外部へ依頼を送信し、料金が発生する場合があります。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/provider-openrouter @hagent/core
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { openrouter } from '@hagent/provider-openrouter'; console.log(typeof openrouter)"
```

## 使用例

環境変数 `OPENROUTER_API_KEY` に API キー、`MODEL` に利用可能なモデル ID を指定します。

```js
import { run } from "@hagent/core";
import { openrouter } from "@hagent/provider-openrouter";

const apiKey = process.env.OPENROUTER_API_KEY;
const provider = openrouter({ apiKey });
const result = await run("こんにちは", { provider, model: process.env.MODEL, maxTurns: 1 });
console.log(result.status, result.text);
```

提供元を含むモデル ID を指定します。継続時は reasoning_details を含む result.messages を history に渡します。 設定には独自の fetch を渡せます。

[ソースからのビルド手順と組み合わせ例](https://github.com/oz-coden/Hagent#readme)

## ルーティングと追加設定

```ts
import { openrouter } from "@hagent/provider-openrouter";

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("Missing OPENROUTER_API_KEY");
const provider = openrouter({
  apiKey,
  headers: { "HTTP-Referer": "https://example.org", "X-Title": "Example" },
  provider: { zdr: true, allow_fallbacks: false, order: ["ExampleProvider"] },
  temperature: 0,
  maxOutputTokens: 1024,
  parameters: { reasoning: { effort: "low" } },
});
```

order は対象モデルで利用できる提供元の識別子に置き換えてください。ルーティング設定は各要求の JSON 本文の provider に入ります。provider と parameters.provider の併用はできません。maxOutputTokens は max_tokens に変換します。独自の HTTPS エンドポイントも指定できます。

[OpenRouter の ZDR 設定](https://openrouter.ai/docs/guides/features/zdr)は推論のルーティングに適用されます。アカウントとガードレールの Safety Retention 設定も確認してください。外部 Tool やホストの履歴保存は別に管理します。[共通設定](https://github.com/oz-coden/Hagent/tree/main/packages/provider-http#provider-の設定)
