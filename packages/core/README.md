# @hargeness/core

モデル要求、Tool の引数検査・順次実行、履歴、使用量、取消を扱います。自作 Provider だけで試せます。

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で ESM として利用します。npm 公開後の導入コマンドは `npm install @hargeness/core` です。

```js
import { run } from "@hargeness/core";

const provider = {
  capabilities: { streaming: false, tools: false },
  async generate() { return { text: "OK" }; },
};
const result = await run("確認", { provider, model: "local", maxTurns: 1 });
console.log(result.status, result.text);
```

Tool.parameters は同期の draft-07 オブジェクトです。Ajv と ajv-formats で検証し、未知の format は拒否します。実行上限は未指定時に無制限です。必要に応じて maxTurns、maxCalls、signal、authorize を指定してください。

[公開前のビルド手順と組み合わせ例](https://github.com/oz-coden/Hargeness#readme)

invokeTool(tool, args, { authorize, signal }) はモデルを介さず検証と認可を経て Tool を直接実行します。画像入力は imageInput(name, mimeType, bytes) で作成し、run の images に渡します。vision(prompt, files) で true（現在のモデル）、モデル名（今回の切り替え）、false（メタデータだけ）を選択します。選択先が実際に画像に対応していることはホストが確認してください。
