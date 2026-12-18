# @hagent/provider-http

公式 Provider が共用する HTTP・SSE 処理です。独自の Chat Completions 互換 Provider にも利用できます。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/provider-http
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { chat } from '@hagent/provider-http'; console.log(typeof chat)"
```

## 使用例

```js
import { chat } from "@hagent/provider-http";

export function compatible(apiKey, endpoint) {
  return chat({ apiKey }, endpoint);
}
```

endpoint には信頼する HTTPS の完全な URL を渡してください。実行時に Bearer 認証で鍵が送られます。任意の第3引数は `{ streamUsage, reasoningDetails }` です。`streamUsage` は既定で true で、使用量を要求します。false で stream_options を省略します。`reasoningDetails` は既定で false です。対応する接続先で true にすると reasoning_details を保存し、後続の要求に含めます。通常の導入では各社の Provider を直接利用できます。

[ソースからのビルド手順と組み合わせ例](https://github.com/oz-coden/Hagent#readme)

## Provider の設定

公式の各 Provider は構築時に以下の設定を受け取ります。ホストが信頼する設定値を渡してください。設定変更時は新しい Provider を作ります。

| 項目 | 取り扱い |
| --- | --- |
| `headers` | 文字列のキーと値を持つ追加ヘッダー。大文字と小文字を区別せず、重複や認証、Host、Content-Type、Accept などの予約済みヘッダーを拒否します。 |
| `endpoint` | API キーを送る完全な URL。HTTPS を使います。HTTP は localhost、127.0.0.1、[::1] に限ります。認証情報やフラグメントを含めないでください。chat の第2引数より優先されます。 |
| `temperature` | 0 以上の有限数。対応範囲は接続先とモデルに依存します。 |
| `maxOutputTokens` | 正の安全な整数。chat は既定で max_completion_tokens を送信し、第3引数の outputTokenField で max_tokens に変更できます。 |
| `parameters` | リクエスト本文に加える JSON オブジェクト。各 API のフィールド名を使います。 |

モデル、履歴、Tool 定義、ストリーミング、単一候補、Responses の保存設定などの管理項目や、共通設定と同じ値を二重に指定すると構築時に失敗します。任意の追加項目を接続先が受理するかは検査しません。出力形式を変更する指定はアダプターの解析に影響します。独自の fetch には認証情報も渡されます。

## 推論テキスト

`chat` の `generate` にリクエスト単位で `onReasoning(delta)` を指定すると、SSE の `delta.reasoning` または `delta.reasoning_content` に含まれる文字列を受け取れます。本文や署名付きの `reasoning_details` とは別に扱います。表示や保存を許可したリクエストだけに指定してください。
