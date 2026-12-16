# @hagent/memory

長期記憶の保存・検索・更新・削除を提供します。保存先を省略するとそのインスタンス内だけで保持します。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/memory
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { memory } from '@hagent/memory'; console.log(typeof memory)"
```

## 使用例

```js
import { memory, memoryTools } from "@hagent/memory";

const store = new Map();
const notes = memory({ scope: "user:42" }, store);
const note = notes.save("説明には TypeScript を使う");
notes.update(note.id, "説明には短い TypeScript の例を使う");
console.log(notes.search("typescript"));
const tools = memoryTools(notes, ["search"]); // Core の tools に渡す
notes.delete(note.id);
```

- scope はホストが認証済みの情報から決め、利用者ごとにビューを作ります。共有の Map または SQLite の `db.table<MemoryEntry>("notes")` を第 2 引数に渡せます。検索は大文字・小文字を区別しない部分一致で、空文字列なら閲覧可能な全件です。
- `memory({scope, allow(operation, entry, newText) { … }}, store)` の同期判定で true を返した操作のみ許可できます。保存は新規レコード、更新は既存レコードと変更後のテキスト、検索と削除は既存レコードを検査します。省略時は同じ scope 内で全操作を許可します。検索拒否時は結果から除外し、更新・削除では他の scope の ID と存在しない ID を区別しません。
- Agent に許す操作だけを配列に指定します。search / save / update / delete に対応する Tool 名は memory_search / memory_save / memory_update / memory_delete です。すべて同じビューを通り、引数から scope は設定できません。モデルに見せる Tool 結果にはレコードの ID や scope も含まれます。機密情報を含めない識別子を選んでください。
- 自動保存やプロンプトへの自動挿入はありません。保存してよい内容、検索結果を送る相手、情報の保持期間はホストで決めてください。削除しても過去の会話や Tool 結果のコピーは残り得ます。

`memoryTools` の結果は指定した操作順に並びます。`invokeTool` で直接呼ぶと、search は MemoryEntry の配列、save と update は MemoryEntry、delete は真偽値を返します。
