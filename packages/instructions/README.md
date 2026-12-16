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
