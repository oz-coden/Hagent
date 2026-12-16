# @hagent/provider-gemini

Gemini streamGenerateContent に対応する Provider です。下の例は外部へ依頼を送信し、料金が発生する場合があります。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/provider-gemini @hagent/core
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { gemini } from '@hagent/provider-gemini'; console.log(typeof gemini)"
```

## 使用例

環境変数 `GEMINI_API_KEY` に API キー、`MODEL` に利用可能なモデル ID を指定します。

```js
import { run } from "@hagent/core";
import { gemini } from "@hagent/provider-gemini";

const apiKey = process.env.GEMINI_API_KEY;
const provider = gemini({ apiKey });
const result = await run("こんにちは", { provider, model: process.env.MODEL, maxTurns: 1 });
console.log(result.status, result.text);
```

完全な関数引数を返すモデルを使用してください。継続時は署名を含む result.messages を history に渡します。 設定には独自の fetch を渡せます。

[ソースからのビルド手順と組み合わせ例](https://github.com/oz-coden/Hagent#readme)

## 生成設定

[共通設定](https://github.com/oz-coden/Hagent/tree/main/packages/provider-http#provider-の設定)の temperature と maxOutputTokens は generationConfig に入ります。追加項目は parameters.generationConfig に指定します。endpoint は SSE 用の完全な URL です。パスの `{model}` はモデル名を URL エンコードした値に展開されます。固定 URL の場合、モデルの切り替えは接続先で管理してください。

以下は独立した設定例です。`apiKey` には環境変数 `GEMINI_API_KEY` の値を渡します。

```js
import { gemini } from "@hagent/provider-gemini";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) throw new Error("Missing GEMINI_API_KEY");
const provider = gemini({
  apiKey, temperature: 0.3, maxOutputTokens: 1024,
  parameters: { generationConfig: { topP: 0.9 } }
});
```
