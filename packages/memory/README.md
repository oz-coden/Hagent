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

## 要求ごとに記憶を選ぶ

`memoryContext(view, options)` は権限を設定済みのビューから、モデルへ渡す本文の配列 `items` と任意の回答後処理 `afterReply` を作ります。参照と抽出は独立して省略できます。既存の `memoryTools` や利用者による直接保存にも影響しません。

```js
import { memoryContext } from "@hagent/memory";

export function prepare(view, request, policy) {
  return memoryContext(view, {
    recall: {
      limit: policy.limit,
      score: entry => policy.relevance(request, entry),
    },
    capture: {
      extract: (answer, signal, model) => policy.extract(request, answer, signal, model),
      accept: text => policy.canSave(request, text),
    },
  });
}
```

- 参照する場合は上限件数を非負の安全な整数で指定します。0 なら読み取りません。閲覧できる有効な項目を全件評価し、正の有限スコアを持つ本文を降順で選びます。同点ではビューの順序を保ちます。対象が多い場合はホストの検索処理で直接 items を用意できます。
- 抽出を行う場合だけ capture を指定します。モデル、入力範囲、時間、費用はホストが管理します。extract は保存せず、候補の文字列、文字列の配列、または undefined を返します。accept は保存直前に現在の設定、出所、長さ、重複、保持件数などを同期判定し、許可する場合のみ true を返します。削除や設定変更の前に開始した抽出を無効にする場合は、開始時の世代番号と現在値も照合してください。
- ホストから直接使う場合、正常に回答した後に `await context.afterReply?.(answer, signal, current)` を呼びます。current は現在の利用権限を確認する非同期関数です。抽出前後に検査し、中止時や拒否時には保存しません。既定の追記では view.save が作成権限を検査します。保存済みの内容を無断で上書きしたり、古い項目を自動削除したりしません。

### 複数候補の処理

同一の抽出結果の空白だけの候補を除き、完全一致する文字列を最初の出現順で一つにまとめます。accept を通った候補を既定では個別に追記します。保存済みの記憶との比較、訂正、統合を行う場合は capture.commit で追記処理を置き換えます。

```js
function captureFor(view, policy) {
  return {
    extract: policy.extract,
    accept: policy.accept,
    commit(candidates) {
      for (const text of candidates) {
        const entries = view.search();
        if (entries.some(entry => entry.text === text)) continue;
        const match = policy.match(entries, text);
        if (match) view.update(match.id, policy.merge(match.text, text));
        else view.save(text);
      }
    },
  };
}
```

commit には許可済みの候補、signal、current が渡ります。非同期処理を挟む場合は保存直前に current、signal、対象の更新状態と権限を再確認してください。複数の更新は自動的にはロールバックされません。一括確定が必要な場合はホストがストアのトランザクションを利用します。

### Interface との接続

Web の requestMemory、CLI と Discord の memory はモデル要求のたびに同期で評価します。いずれも bindMemory を使い、受け取った本文をその要求だけに加えます。会話履歴には注入した本文を追加しません。回答や Tool 出力に転記された内容は履歴に残り得ます。標準の memory_ 系 Tool は実行直前にも設定を確認します。独自 Tool や独自の保存処理ではホストが権限を確認してください。

正常終了後の抽出には最後の要求で選ばれたモデル ID を extract の第3引数として渡します。抽出中にモデルが変わったり、権限や記憶の利用設定が無効になったりした場合は、再確認時に候補を破棄します。既に送信したデータは取り消せません。

### 実行時の権限確認

`bindMemory` の authorize は記憶参照の有無にかかわらず各モデル要求の前に実行します。guard は元の Tool 認可に加えて現在の許可一覧をすべての Tool に適用し、memory_ で始まる操作には記憶の有効設定も適用します。判定は同じ要求中に複数回行われるため、副作用を含めないでください。

## ホストDBからの参照

`visibleRows(rows, policy, project)` はホストの既存行を一時的な記憶ビューに変換し、参照可能な元の行を返します。ID の重複は拒否します。時刻は 0 として扱います。入力行には公開可能な列だけを含めてください。`rankMemories` は参照可能な行に対して、ホストが指定した分かち書き、語の重み、同点時の比較、件数で順位付けします。
