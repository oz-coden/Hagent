# @hagent/scope

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系向けの階層と参照方向の判定です。

```sh
npm install @hagent/scope
```

```js
import { scopes } from "@hagent/scope";
const access = scopes([
  { id: "web" },
  { id: "private", parentId: "web", policy: { memory: { allowOutsideRead: false } } }
]);
const mine = new Set(["web", "private"]);
console.log(access.allows({
  from: "web", to: "private", resource: "memory", operation: "read"
}, ({from, to}) => mine.has(from) && mine.has(to))); // false
```

from は要求元、to は保存先です。第2引数の同期関数で、現在の利用者が両方の領域にアクセスできるかホストが確認します。同じ木の読取は既定で許可し、外へ読む readOutside と外から読ませる allowOutsideRead を通過する各境界で判定します。memory と history などは別々に設定できます。

別の木の読取や別 Scope への create、update、delete には scopes の第2引数に `[{from, to, resource, permissions: {read: true}}]` の形式で操作ごとに許可を指定します。許可は逆方向や第三の Scope に伝播しません。書き込みは読取とは独立です。設定変更時は判定器を再生成してください。
