# @hagent/instructions

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で、カスタム指示を項目単位で管理します。

```sh
npm install @hagent/instructions
```

```js
import { instructions, compose } from "@hagent/instructions";
const personal = instructions("user-1");
const item = personal.add("日本語で回答する", { title: "言語" });
personal.update(item.id, { order: 1 });
console.log(compose({ personal: personal.list() }));
```

保存先は既定でメモリです。第2引数に共有 Map または SQLite の `db.table<Instruction>("instructions")`、第3引数に read、write、delete と Scope ID を受け取る同期許可関数を渡せます。未指定ならその Scope 内で全操作を許可します。Scope はホストが決定してください。

list、add、update、duplicate、delete で編集します。compose は host、personal、preset、groups（親から子）、chat の順に各層の有効な本文を order 順で連結します。overrides は個人指示の ID をキーとする真偽値で、保存した項目やホスト指示は変更しません。次の要求で最新の一覧を再取得してください。

## 複数のインターフェースで設定を共有する

workspace({ catalog, store }) は、個人指示、プリセット、グループ、モデル選択を利用者 ID ごとに管理します。catalog は利用者に提供するモデルと Tool を返すホスト関数です。store には専用の Map または SQLite テーブルを指定します。共有する場合は同じ workspace インスタンスを使います。personal(userId) は Web と同じ指示項目を list、add、update、delete するためのビューです。認証と対象者の決定はホストで行ってください。

Profile には workspace、userId、利用時に再検査する authorize(id) を渡します。任意の chat はグループと会話設定、once は今回の設定、extra は接続先固有の指示です。resolveProfile(profile, temporary) がモデル・設定値・指示・Tool の範囲を解決します。別のインターフェースに設定を共有しない場合は保存先を分けてください。

## 抽出モデルを選択する

会話用の models とは別に、ホストが catalog.extraction を設定します。例えば `{ models: ["compact", "precise"], defaultModel: "compact" }` を指定すると、利用者はどちらかの ID または false（無効）を Settings.extraction に指定できます。未指定は継承です。候補外の ID は新規設定時に拒否し、保存済みの ID が候補から外れた場合はその選択での抽出を停止します。

- models が空なら選択できません。defaultModel を省略した場合の初期値は無効です。catalog.extraction 自体を省略した場合は従来のホスト指定の回答後処理を維持し、利用者からモデル ID は指定できません。
- 一時利用、記憶利用の無効化、個人の既定値での extraction: false は抽出を停止します。自動抽出だけを無効化しても既存の記憶は参照できます。
- 候補の指定だけで外部 API は呼ばれません。ホストが抽出処理を接続し、実行条件、入力、予算、時間制限を管理します。

## 複数の利用者で保存先を共有する

Scope ID はホストが認証済みの利用者から決めます。第3引数は操作のたびに呼ばれる同期関数です。保存先を共有するだけでは権限の検査は行われません。

```js
import { instructions } from "@hagent/instructions";

const store = new Map();
export function forUser(userId, canAccess) {
  return instructions(userId, store, (action, scope) =>
    canAccess(userId, action, scope) === true);
}
```

非同期の権限確認が必要な場合はホスト側で完了させてから操作します。
