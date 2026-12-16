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
