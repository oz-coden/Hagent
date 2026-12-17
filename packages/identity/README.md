# @hagent/identity

信頼されたホスト向けの利用者・認証・権限管理です。Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で ESM として利用します。

```sh
npm install @hagent/identity
```

```js
import { identity, everyone } from "@hagent/identity";
import { randomBytes } from "node:crypto";

const accounts = identity({ pepper: randomBytes(32) }); // メモリだけで試す例
const id = accounts.single.id;
accounts.setRole(id, everyone, {
  id: everyone, name: "Everyone", priority: 0,
  permissions: { chat: "allow" }, allowances: { requests: 20 }
});
console.log(accounts.allowed(id, "chat"), accounts.allowance(id, "requests"));
```

初期登録は信頼された管理経路で一度だけ `await accounts.setup(name, password)` を呼びます。第3引数が false なら単独利用を維持し、後から `enable(password)` で同じ ID のまま Owner に移行できます。パスワードの強度検査、ログイン試行制限、TLS、Cookie、CSRF 対策はホストが担当します。API をそのまま外部に公開しないでください。

- `login(name, password, proof)` は成功時にセッショントークンを返します。任意の secondFactor で追加の証明を検査できます。session、logout、revoke で照合、個別終了、利用者単位の失効を行います。既定は8時間です。localLink は単独利用者か Owner 用の使い捨てトークンを返し、exchange で5分以内に交換します。パスワードと追加認証を省略するため、発行と交換はローカル専用の信頼された経路に限定してください。
- SQLite では store に `db.table<State>("accounts")` を指定します。DB とは別に固定のランダムな Pepper（32バイト以上）を保管してください。Argon2id と HMAC-SHA256 を使用します。セッションはメモリ上でのみハッシュを保持し、再起動で失効します。単一の管理インスタンスで使用し、変更時にアカウント一覧全体を保存します。
- 操作者 ID はホストがセッションから解決します。管理操作には identity.users.create、identity.users.manage、identity.users.delete、identity.users.reset、identity.roles.manage を使用します。setRole に null を渡すと削除します。assign は追加ロール一覧を置き換えます。非管理者は利用枠付きのロールを変更できません。
- 権限は高い順位から最初の明示設定を採用し、未設定は拒否します。Owner と identity.administrator もホスト制限や予算の対象です。実行直前に再判定してください。transfer は現 Owner のパスワードを要求します。追加認証が必要な管理操作はホストで確認してください。
- linkVerified は外部サービスで本人確認済みの ID だけを登録します。unlink も本人確認後に呼びます。アカウント削除・停止に伴う他ストアの削除、実行取消、予約停止はホストで処理します。

`accounts.memberIds(["staff", "support"])` はいずれかのロールに現在所属する利用者 ID を重複なく返します。everyone を指定すると全員です。過去の利用量を集計できるよう無効な利用者も含み、削除済みの利用者は含みません。呼び出し元で集計の閲覧権限を確認してください。

`accounts.onDisabled(id => ...)` は無効化・削除の保存とセッション失効の後に呼ばれます。登録解除関数を返します。コールバック内の処理はホストがエラー処理してください。

## 外部アカウント連携

`accountLinks(accounts, "discord", id => accounts.allowed(id, "discord.link"))` は、認証済みの利用者向けの確認コードを発行します。issue(id, externalId) は前回のコードを失効させます。5分以内に外部サービスで本人確認した ID とコードを redeem(externalId, code) に渡します。ID の入力だけでは連携されません。コードをログや公開チャンネルに残さないでください。

コードの照合情報はプロセス内だけに保持します。unlink(id, externalId) は本人の連携を解除し、その利用者のセッションも失効させます。終了時には close() を呼んでください。

無効化と削除では確定後に onDisabled の各購読者を呼び出します。ある購読者の失敗で他の購読者への通知は止まりません。非同期処理の完了は待たないため、失敗の記録や再試行が必要な処理は購読側で管理してください。

## アカウントの無効化を処理に反映する

ホストで実行中の処理を利用者ごとに管理している場合、無効化・削除の通知をキャンセルに接続できます。ホストの終了時には返された関数で購読を解除します。

```js
export function watchAccount(accounts, userId, controller) {
  return accounts.onDisabled((id) => {
    if (id === userId) controller.abort();
  });
}
```

通知は購読後の変更に対して届きます。購読を開始してから現在の権限を確認し、処理側にも controller.signal を渡してください。
