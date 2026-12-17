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

## 利用者別の共有設定

`sharing(store)` が返す関数に、認証済みの利用者 ID、要求元 Scope、最新の nodes・rules・sources・authorize を渡します。list は表示可能な参照先と実効権限、change は本人の希望の保存、allows は取得時の判定に使います。対象は history、memory、instructions、preset です。manual は本人だけに表示、agent はモデルの要求に応じた取得、automatic は自動参照です。各方式は独立に選択できます。設定による許可は読み取りに限ります。

ホストは存在を開示できる参照先だけを sources に含め、認証、所属、回答の公開先などを authorize で確認します。利用者の選択はホストの許可と Scope 境界を超えません。設定は要求元、参照先、対象、利用者、binding ごとに保持します。binding は公開可能な世代識別子です。アカウントを再連携したら新しい値に変更し、過去の設定を復元しないでください。連携前の本人の記憶には prelink の許可も必要です。取得や送信のたびに現在の連携を解決し直します。

## 別の Scope に作成だけを許可する

次の例では下書きから共有先への新規作成だけを許可します。対象への所属確認は操作ごとに行います。

```js
import { scopes } from "@hagent/scope";

const route = { from: "draft", to: "shared", resource: "memory" };
const access = scopes([{ id: "draft" }, { id: "shared" }], [
  { ...route, permissions: { create: true } }
]);
const membership = new Set(["draft", "shared"]);
const member = ({ from, to }) => membership.has(from) && membership.has(to);
console.log(access.allows({ ...route, operation: "create" }, member)); // true
console.log(access.allows({ ...route, operation: "update" }, member)); // false
```
