# @hagent/mcp-client

[MCP](https://modelcontextprotocol.io/) サーバーを [公式 TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) で接続し、選んだ操作を Hagent の Tool として使います。Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で使用します。

```sh
npm install @hagent/core @hagent/mcp-client
```

## 接続から終了まで

次の例では、ホストが用意したサーバーの `docs.search` を `docs__search` として許可します。`provider` と `model` はアプリケーションで設定します。

```js
import { run } from "@hagent/core";
import { connectMcp } from "@hagent/mcp-client";

export async function answer(prompt, provider, model, signal) {
  const session = await connectMcp({
    transport: { type: "stdio", command: process.execPath, args: ["./server.mjs"] },
    signal,
  });
  try {
    const tools = session.tools({
      namespace: "docs",
      allow: [{ name: "docs.search", as: "search", description: "Search project docs" }],
    });
    return await run(prompt, { provider, model, tools, signal });
  } finally {
    await session.close();
  }
}
```

- `catalog()` は取得済みの名前、説明、入力スキーマのコピーを返します。接続しただけでモデルにツールを渡すことはありません。カタログの変更を取り込む場合は、再接続して許可する定義を確認します。
- `tools({ namespace, allow, authorize })` で使う `allow` にはサーバーのツール名か、上の例のような指定を並べます。既定の名前は `namespace__元の名前` で、元の名前のドットはアンダースコアに置き換えます。英数字、ハイフン、アンダースコアの計 64 文字以内に収まらない名前や衝突には別名を指定します。未知の名前や重複はエラーです。
- 任意の `authorize({ name, args }, context)` は呼び出しごとに元の名前と引数のコピーを受け取ります。同期または非同期で true を返す場合のみ呼び出します。Tool はキャッシュ不可、作用は不明として扱います。
- 入力は Core が検査可能な同期 JSON Schema（オブジェクト、draft-07 互換の範囲）に限定します。出力は `text`（文字列配列）、`omitted`（省略した非テキストブロック数）、任意の `structuredContent` です。サーバーからの指示、結果の `_meta`、画像ブロック、エラーの詳細はモデルに転送しません。構造化データと本文は転送対象です。
- `signal` で接続全体を、Core のシグナルで個々の呼び出しを取り消せます。必ず `close()` を待ってください。呼び出し中断、`MCP_TOOL_ERROR`、`MCP_REQUEST_FAILED`、`MCP_RESULT_LIMIT` の場合、サーバー側で処理が完了している可能性があります。再実行前に状態を確認してください。

## 接続設定

- **stdio** は実行ファイル `command` と任意の `args`、`env`、`cwd` を受け取ります。SDK の基本環境に指定した変数を加えます。子プロセスはホストの実行ユーザー権限で起動します。許可リストはサーバー自体の権限を制限しません。
- **Streamable HTTP** は `{ type: "http", url, headers, fetch }` を使います。`headers` と `fetch` は任意です。HTTPS またはローカルの HTTP（127.0.0.1、[::1]、localhost）を使用し、URL に認証情報やフラグメントを含めないでください。標準の通信ではリダイレクトを拒否します。認証ヘッダーはホストが用意します。
- 接続先、実行コマンド、設定ファイルはホストの信頼できる設定から渡してください。サーバーはスキーマや説明を提供し、選択した操作の引数を受け取ります。信頼できる接続先だけを利用し、必要な権限だけを与えてください。サーバーの Tool 以外の機能（リソース・プロンプトの取り込みなど）は公開しません。

`protocol` は既定で `"auto"`、従来の初期化に固定する場合は `"legacy"` です。上限は `connectMcp` に指定します。

| 設定 | 既定 | 対象 |
| --- | ---: | --- |
| `timeoutMs` | 30000 | 接続と一覧取得の合計、個々の呼び出し |
| `maxPages` | 16 | 一覧取得のページ数 |
| `messageBytes` | 2097152 | stdio 受信バッファまたは HTTP 応答ストリームごとのバイト数 |
| `catalogBytes` | 524288 | 一覧取得後のツール定義全体の JSON バイト数 |
| `resultBytes` | 65536 | モデルに渡す 1 件の結果の JSON バイト数 |
