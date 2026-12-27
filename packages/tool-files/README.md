# @hagent/tool-files

ホストが指定したディレクトリで UTF-8 テキストを扱う Tool 群です。Shell や外部コマンドを必要としません。Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で使用します。

```sh
npm install @hagent/core @hagent/tool-files
```

## 読み取りと編集

既存のディレクトリを指定し、返り値を Core の `run` の `tools` に渡します。既定では一覧・読み取り・検索だけを許可します。

```js
import { fileTools, readOperations, writeOperations } from "@hagent/tool-files";

const tools = await fileTools({ root: "./notes" });
const editor = await fileTools({
  root: "./notes",
  operations: [...readOperations, ...writeOperations],
  authorize: ({ path }) => path !== "private" && !path.startsWith("private/"),
});
```

`operations` は許可する名前の全体です。`writeOperations` は作成、置換、ディレクトリ作成を含みます。移動と削除は個別に選択します。権限の異なる Tool 群は同じ Run に重ねて登録しないでください。

| Tool | 入力と動作 |
| --- | --- |
| `list_files` | `path` の直下を `entries` に返します。ディレクトリの既定はルートを表す `.` です。 |
| `read_file` | `path` の `text` と内容の SHA-256 である `revision` を返します。`nextOffset` が null になるまで、同じ `revision` と `offset: nextOffset` で続けてください。位置は 0 始まりの UTF-16 コード単位です。 |
| `search_files` | `path`（既定 `.`）以下で `query` を大文字小文字を区別して文字列検索します。1 行につき先頭の一致を返します。`matches` には相対パス、1 始まりの行、ファイル内の位置、抜粋が入ります。 |
| `write_file` | `path` に `text` を作成します。既存ファイルの全体を置換する場合は読み取った `revision` が必要です。 |
| `edit_file` | `path` と `revision` を指定し、`oldText` がちょうど 1 回出現するときだけ `newText` に置換します。正規表現や置換変数は使いません。 |
| `make_directory` | `path` にディレクトリを 1 つ作成します。親は事前に用意します。 |
| `move_file` | `path` と `revision` で指定したファイルを未使用の `destination` に移動します。 |
| `delete_file` | `path` と `revision` で指定したファイル 1 件を削除します。ディレクトリは削除できません。 |

`CONFLICT` のときは最新の内容を読み直し、編集を再検討します。`AMBIGUOUS_EDIT` のときは前後の内容も含めて一致箇所を絞ります。作成と更新は同じディレクトリに一時ファイルを書いてから反映します。更新時は基本のパーミッションを引き継ぎます。所有者、ACL、拡張属性の保持は保証しません。新規作成と移動はハードリンクを作成できるファイルシステムが必要です。移動中に中断すると両方の名前が残る場合があります。`outcome: "unknown"` のときは反映状況を確認してください。

## 範囲と上限

- 相対パスを `/` で区切ります。絶対パス、親への移動、途中の `.`、空の区切り、バックスラッシュ、シンボリックリンク、複数のハードリンクを持つファイル、NUL や不正な UTF-8 を含む内容は扱いません。ドットで始まる名前は `includeHidden: true` のときだけ対象です。
- `authorize({ operation, path }, context)` は同期・非同期に対応します。明示的に true を返した対象だけを許可します。一覧・検索では各候補、移動では両方のパス、変更時には反映直前にも確認します。検索はファイル内容を返すため、読み取りと同等のアクセス権を設定してください。下位のパスへの直接指定も考慮してポリシーを定義してください。
- `limits` は必要な項目だけ指定できます。既定は 1 ファイル `fileBytes: 1048576`、結果の JSON `resultBytes: 32768`（最小 256）、走査項目数 `entries: 2000`、検索件数 `matches: 80`、検索対象の合計 `scanBytes: 8388608`、検索の深さ `depth: 12` です。一覧・検索の `truncated` は上限到達を、検索の `skipped` はサイズ・形式・深さなどで省略した件数を表します。
- 同一の Tool 群で変更中に別の変更が来た場合は `BUSY` を返します。版の照合と書き込みは別の操作です。外部プロセスとの排他や OS レベルの隔離は提供しません。ホストが管理し、他のプロセスが同時に差し替えない作業領域で使ってください。Linux ではディレクトリを開いたまま `/proc/self/fd` から操作します。Linux 以外ではパスの検査を利用します。
- 読み取った内容はモデルへ送信されます。秘密情報を作業領域に置かず、必要に応じて実行ユーザーやマウントを分離してください。Shell や MCP サーバーの権限にはこの設定は及びません。
