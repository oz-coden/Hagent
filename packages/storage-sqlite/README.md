# @hargeness/storage-sqlite

Node.js の組み込み SQLite を使う同期的な JSON ストアです。他の Hargeness パッケージは不要です。

```js
import { sqlite } from "@hargeness/storage-sqlite";

const db = sqlite("agent.sqlite");
try {
  const notes = db.table("example");
  notes.set("id", { text: "hello" });
  console.log(notes.get("id"), notes.values());
} finally {
  db.close();
}
```

- `sqlite(path)` は新しいファイルまたは `:memory:` だけを初期化します。ファイルシステム上のパスを指定してください。SQLite の `file:` URI は受け付けません。既存ファイルは application_id、user_version、スキーマを照合します。既存の空ファイル、旧 DB、未知の形式は拒否します。既存 DB を移行・初期化する機能はありません。
- `db.table<T>(name)` は名前で区別した保存領域です。キーは文字列です。get は未登録時に undefined、delete は削除した場合に true を返します。values の順序は未規定です。set は同じキーを 1 文で置換します。undefined、非有限数、BigInt、Date など JSON の往復で変わる値は拒否します。
- 型引数はホストが指定します。利用機能ごとに別の名前を使い、同じ領域で異なる型を混ぜないでください。任意のデータ型のスキーマ検証はホストに委ねます。保存する会話・Tool 結果・成果物・会計・記憶は暗号化されません。
- 単一ホストで使用します。複数操作や別の保存領域にまたがる処理は一括で確定されません。実行中の処理が終了してから close を呼んでください。
