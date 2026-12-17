# @hagent/model-registry

複数の Provider のモデル一覧と選択権限を管理する。モデル ID はアプリケーション内で一意とし、通信に使用するモデル名を model に分ける。

```js
import { modelRegistry, validateModels } from "@hagent/model-registry";

const rows = [
  { id: "main", aliases: ["standard"], provider: "local", model: "example",
    name: "Example", capabilities: ["text"], contextWindow: 8192 }
];
validateModels(rows);
const registry = modelRegistry({
  models: () => rows,
  allow: (user, model, purpose) => user.active && purpose !== "fallback"
});
const user = { active: true };
registry.choices(user); // [{ id: "main", name: "Example" }]
registry.resolve(user, "standard", "select", ["text"]);
```

保存と認証はホストが担当する。一覧の保存前に validateModels を呼ぶ。別名と ID の衝突、不正な料金・コンテキスト上限を拒否する。pricing は currency、perTokens、input、output と任意の request、image で構成する。価格は有限の非負数で、課金処理と通信は行わない。

choices の結果は @hagent/instructions の Catalog.models に渡せる。list、resolve、routes はホスト向けに完全な定義のコピーを返す。ブラウザから受け取った ID は毎回実行前に resolve で確認する。権限の再確認には最新の認証情報を渡す。

routes は primary を default 権限で確認し、指定順に fallback 権限のある候補だけを加える。別名による重複は除く。未登録 ID と利用できない主モデルはエラーになる。実際の再試行可否や副作用の判定はホストで行う。モデル一覧に鍵や秘密値を保存しない。
