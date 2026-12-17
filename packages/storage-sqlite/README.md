# @hagent/storage-sqlite

Node.js の組み込み SQLite を使う同期的な JSON ストアです。他の Hagent パッケージは不要です。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/storage-sqlite
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { sqlite } from '@hagent/storage-sqlite'; console.log(typeof sqlite)"
```

## 使用例

```js
import { sqlite } from "@hagent/storage-sqlite";

const db = sqlite("agent.sqlite");
try {
  const notes = db.table("example");
  notes.set("id", { text: "hello" });
  console.log(notes.get("id"), notes.values());
} finally {
  db.close();
}
```

- `sqlite(path)` は新しいファイルまたは `:memory:` だけを初期化します。ファイルシステム上のパスを指定してください。SQLite の `file:` URI は受け付けません。既存の空ファイル、対応外のスキーマ、未知の形式は変更せず拒否します。
- ファイルは本パッケージの現行形式（application_id `0x48415247`、user_version `1`、所定の documents テーブルのみ）を使います。書き込みには SQLite の既定のロールバックジャーナル方式（DELETE）を使います。ヘッダーの読み書きバージョンが両方 1 のファイルだけが対象です。
- WAL 形式や `-wal`・`-shm` が残るパスは SQLite で開く前に拒否します。本体なしで `-journal` だけがある場合も初期化しません。既存の本体を読み取り専用で事前検査し、対応形式の場合だけ SQLite に未完了の書き込みのロールバックを任せ、スキーマを再確認します。関連ファイルを手動で削除しないでください。
- 検査から close まで同じローカルファイルを単独で所有してください。検査中の別プロセスによる変更・差し替え、破損した DB の修復、DB 移行は対象外です。
- `db.table<T>(name)` は名前で区別した保存領域です。キーは文字列です。get は未登録時に undefined、delete は削除した場合に true を返します。values の順序は未規定です。set は同じキーを 1 文で置換します。undefined、非有限数、BigInt、Date など JSON の往復で変わる値は拒否します。
- 型引数はホストが指定します。利用機能ごとに別の名前を使い、同じ領域で異なる型を混ぜないでください。任意のデータ型のスキーマ検証はホストに委ねます。保存する会話・Tool 結果・成果物・会計・記憶は暗号化されません。
- 複数操作や別の保存領域にまたがる処理は一括で確定されません。実行中の処理が終了してから close を呼んでください。

- `table.batch([{ id, value }, ...])` は同じテーブルの変更をまとめて確定します。value が undefined の要素は削除します。途中の失敗時は全変更を取り消します。

## ホストの既存接続

`immediate(db, write)` は既存の DatabaseSync 接続で BEGIN IMMEDIATE を実行し、同期処理 write の結果をコミットします。例外時はロールバックします。ネストや非同期処理には対応しません。接続とスキーマはホストが管理します。
