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

## 所有者と参照の方向

```js
import { memory } from "@hagent/memory";
import { scopes } from "@hagent/scope";

const graph = scopes([{ id: "web" }, { id: "cli" }], [
  { from: "web", to: "cli", resource: "memory", permissions: { read: true } },
]);
function personal(store, accounts, ownerId, scope, conversationId) {
  return memory({
    ownerId, scope, conversationId,
    access: q => graph.allows(q, () => accounts.allowed(ownerId, "memory." + q.operation)),
  }, store);
}
```

ホストが所有者・所属・取得元を決めます。ownerId は未指定同士を含めて完全一致が必要です。既存の所有者なしの記憶は自動移管しません。access は同一 scope 判定を置き換え、同じ場所での操作にも適用します。allow は追加条件です。外部連携やチャンネル権限も操作ごとに確認してください。識別子は Tool 結果に含まれます。

管理用の list は無効な項目も含め、setEnabled は閲覧と更新、move は移動元の閲覧・削除と移動先の作成を要求します。移動しても所有者と取得元は維持します。remove は無効な項目も削除できます。これらの操作は Tool に公開されず、無効な項目はすべての Tool から除外されます。
