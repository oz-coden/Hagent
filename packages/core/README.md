# @hagent/core

モデル要求、Tool の引数検査・順次実行、履歴、使用量、取消を扱います。自作 Provider だけで試せます。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/core
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { run } from '@hagent/core'; console.log(typeof run)"
```

## 使用例

```js
import { run } from "@hagent/core";

const provider = {
  capabilities: { streaming: false, tools: false },
  async generate() { return { text: "OK" }; },
};
const result = await run("確認", { provider, model: "local", maxTurns: 1 });
console.log(result.status, result.text);
```

Tool.parameters は同期の draft-07 オブジェクトです。Ajv と ajv-formats で検証し、未知の format は拒否します。実行上限は未指定時に無制限です。必要に応じて maxTurns、maxCalls、signal、authorize を指定してください。

`run` が上限で停止した場合、`result.limit` はモデル要求の上限で `requests`、次の Tool 呼び出し一式が残りの枠に収まらない場合は `calls` です。後者ではその一式を実行しません。

[ソースからのビルド手順と組み合わせ例](https://github.com/oz-coden/Hagent#readme)

invokeTool(tool, args, { authorize, signal }) はモデルを介さず検証と認可を経て Tool を直接実行します。画像入力は imageInput(name, mimeType, bytes) で作成し、run の images に渡します。vision(prompt, files) で true（現在のモデル）、モデル名（今回の切り替え）、false（メタデータだけ）を選択します。選択先が実際に画像に対応していることはホストが確認してください。

## 型付き Tool と失敗時の制御

```ts
import { defineTool, tryInvokeTool } from "@hagent/core";

const double = defineTool<{ n: number }, { value: number }>({
  name: "double",
  description: "整数を2倍にする",
  parameters: {
    type: "object", required: ["n"],
    properties: { n: { type: "integer" } }, additionalProperties: false
  },
  execute: ({ n }) => ({ value: n * 2 }),
  toModel: ({ value }) => String(value)
});
const result = await tryInvokeTool(double, { n: 3 });
if (result.ok) console.log(result.value.value);
```

型引数から JSON Schema は生成されません。入力は parameters、出力は任意の outputSchema で検証します。invokeTool は成功値を直接返し、失敗時は例外を投げます。tryInvokeTool は成功値か公開用エラーを返します。取消は両方とも例外です。toModel の省略時は文字列をそのまま、それ以外の JSON 互換値を JSON 文字列でモデルに渡します。

run の既定は `toolErrors: "stop"` です。`"return"` では未登録、引数不正、認可拒否、タイムアウト、実行・出力変換の失敗を呼び出し ID ごとに返し、後続の呼び出しを順に処理します。失敗も maxCalls に含めます。モデルが繰り返す可能性があるため maxTurns と maxCalls を設定してください。重複 ID、認可処理自体の例外、Run の取消、上限到達は継続対象外です。

公開する理由は `throw new ToolError({ code: "UNAVAILABLE", message: "Service unavailable", retryable: true })` のように指定します。通常の例外の詳細は継続時にモデルへ渡しません。timeoutMs は待機を打ち切り、Tool の signal に取消を伝えます。外部操作の完了は不明な場合があります。自動再実行はありません。sideEffect、cacheable、concurrencyKey、progressLabel はホスト向けの情報で、Core は排他制御、重複排除、キャッシュを行いません。

## 別パッケージで Tool を開発する

Tool 側で入力と戻り値を指定し、モデル向けの表現は必要に応じて `toModel` で定義します。Discord の表示や利用者の認可はホスト側で設定できます。異なる戻り値をまとめる場合は `ToolList` を使います。具体的な型を個々の要素にも残すには `satisfies` を使います。

```ts
import { defineTool, type ToolList } from "@hagent/core";

export const label = defineTool<{ n: number }, string>({
  name: "label",
  description: "Format a number",
  parameters: {
    type: "object", required: ["n"],
    properties: { n: { type: "number" } }, additionalProperties: false
  },
  execute: ({ n }) => String(n)
});
export const tools = [label] as const satisfies ToolList;
```

Core をホストと共有する拡張では、対応する Core を peerDependencies と開発用の devDependencies に指定できます。同じ公開エラー形式に対応する Core が複数インストールされた場合も、`isToolError(error)` で判定できます。公開する code と message に秘密情報を含めないでください。通常の例外はモデルに詳細を公開しません。

## ホストによる実行制御

`run`、`invokeTool`、`tryInvokeTool` の `control` にホストの関数を指定できます。引数検証と最初の認可後に呼ばれます。`request.execute()` は認可を再確認してから一度だけ実行できます。過去の結果を返す場合は直前に `await request.authorize()` を呼んでください。認可関数は複数回呼び出せるようにします。呼び出し回数の課金や一度限りの処理は含めません。

制御関数はホストが信頼するコードです。Provider に制御情報は渡りません。未指定時は従来の動作を維持します。重複防止と排他制御には `@hagent/tool-control` を利用できます。

`run` が再認可の直後に追加指示を検出すると、未着手の呼び出しは実行せず、各 ID に未実行の結果を返します。すでに `tool-start` を通知した分は `tool-end` に `skipped: true` を付け、`maxCalls` の枠を消費しません。制御関数は予約を解放し、受け取った例外をそのまま再送出してください。認可が拒否された場合は従来どおり `DENIED` です。

### 実行前の失敗

`invokeTool` と `tryInvokeTool` の共通設定型は `InvokeToolOptions` です。制御下で再認可が拒否された場合は `DENIED`、再認可の例外などで Tool 本体を開始できなかった場合は `PRE_DISPATCH_FAILED` として制御側に未実行を伝えます。呼び出し側の中断は元の中断理由を伝播します。実行後の結果不明は自動的に再実行しません。既存の結果不明の記録は、実際の処理結果を確認してから解決してください。
