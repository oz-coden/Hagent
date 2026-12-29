# @hagent/delivery

通知の受付、配送、再送、照合を宛先ごとに記録する Node.js ライブラリです。具体的な送信と認可はホストが実装します。インポートや登録だけでは送信しません。

```sh
npm install @hagent/delivery
```

定期実行と組み合わせる場合、予約の各実行に対応する安定した ID をホストで決めます。同じ回を復旧するときはその ID を再利用し、次回の通知には別の ID を割り当てます。配送記録と外部サービスの受付結果が食い違う場合に備え、宛先側の受付 ID も照合できるようにしてください。

```js
import { delivery } from "@hagent/delivery";

export function createQueue(store, authorize, send, manage) {
  return delivery({
    store, authorize, manage,
    adapters: { notify: { send } }
  });
}

export function schedule(queue, id, owner, contentId, target, at) {
  return queue.enqueue({
    id, owner, contentId, at,
    destinations: [{ adapter: "notify", target,
      policy: { mode: "at-most-once", maxRetries: 2, delayMs: 1000, factor: 2 }
    }]
  });
}
```

## 実行と認可

- id は論理通知ごとに固定し、同じ通知を復旧する際にも引き継ぎます。定期通知は各予定回に個別の ID を付けます。同一 ID と同一内容の再登録は false を返し、異なる内容は拒否します。target は通知内で重複しない識別子です。
- 本文はホストが保持し、contentId は内容が変化しない参照にします。at と任意の expiresAt は Unix ミリ秒です。永続化する識別子や理由には秘密情報を含めないでください。
- ホストが定期的に `await queue.dispatch(signal)` を呼びます。各回で期限の来た宛先を一巡します。実装例はリポジトリの examples/delivery.mjs にあります。scheduler の dispatch ハンドラーをスケジュールして start を呼びます。around で limits や tool-control の枠を確保してから start(signal) を呼べます。必ずその完了を待ってください。
- authorize(context, signal) が true を返した場合だけ送信します。送信元、利用者の在籍、宛先の閲覧権限、Scope 間の共有、通知設定を直前に確認してください。手動・自動再送も同じ経路を通ります。拒否時は denied の block（既定）、cancel、defer（delayMs 後に再確認）を選べます。deny イベントを管理者への通知に利用できます。
- send(context, signal) は外部サービスの受付を accepted、配送確認を delivered、未配送の確証がある場合だけ failed、それ以外を unknown として返します。例外は unknown とします。成功時は任意の receipt、失敗・不明時は retryable と retryAfterMs を指定できます。認可処理やストアの障害は dispatch の戻り値の id・target 一覧で確認します。配送結果は inspect で確認してください。

## 再送と完了条件

| mode | 自動再送の対象 |
| --- | --- |
| at-most-once（既定） | 未配送が確認できた failed |
| at-least-once | failed と unknown。重複する可能性あり |
| idempotent | failed と unknown。アダプターで idempotent を明示し、context.idempotencyKey を送信先に渡す |
| manual | なし |
| custom | ホストの retry(context, result) が選択 |

maxRetries は初回を除く自動再送枠で既定は 0 です。手動試行も累積試行数に含みます。retryable が false の場合は自動再送しません。delayMs に factor の累乗を掛けて jitterMs 未満の乱数を加え、retryAfterMs が長ければそちらを採用します。次回予定が期限に達する場合や再送を終了した場合は quarantined が true になります。送信先の冪等性保証期間にも注意してください。外部送信とローカル記録の間で障害が起きるため、厳密な一回限りの配送は保証しません。

completeOn の既定は accepted です。delivered を指定すると受付だけでは成功になりません。通知全体の success は all、any、{ required: [対象の target] }、custom（ホストの success 関数）を選べます。全体の成功判定は未完了の他の宛先の送信を取り消しません。

## 復旧と管理

```js
import { DatabaseSync } from "node:sqlite";
import { sqliteStore } from "@hagent/delivery";

const db = new DatabaseSync("outbox.sqlite");
db.exec("PRAGMA busy_timeout = 1000");
const store = sqliteStore(db, "outbound");
```

既定はメモリです。SQLite はホスト所有の専用接続を使い、同じ名前の状態を BEGIN IMMEDIATE で一括更新します。全履歴を読み書きするため、大量配信には分割または独自の Store を検討してください。transaction は同期的に編集を直列化し、例外時には破棄します。組み込みストアは入れ子のトランザクションと Promise を返す編集関数を拒否します。送信前の sending を確定してから外部サービスを呼びます。

1. list()、inspect(id)、unresolved(ageMs) で未解決の宛先と revision を確認します。pause() は新しい送信開始を止め、resume() は再開します。送信中の操作は残ります。
2. sending が残った場合は旧ワーカーの停止を確認します。interrupt(id, target, revision, operator) は状態を unknown にし、設定した再送方針を適用します。照合中に再送したくない場合は先に停止してください。
3. 外部照合後に resolve(id, target, revision, status, operator) で accepted、delivered、failed を反映します。未確定のまま手動再送する場合は retry(id, target, revision, operator, true) で重複リスクを明示します。冪等モード以外はこの指定なしに unknown から手動再送できません。cancel(id, target, revision, operator) は待機・未配送・権限保留が対象です。

operator には changeId、actor、reason を渡します。上記の宛先への管理操作は manage が許可した場合だけ実行し、通知内で同じ変更 ID の再使用や古い revision を拒否します。管理 API、監査記録の閲覧、停止・再開、履歴の削除はホストで権限を制限してください。

history は状態変更と同時に保存されます。audit と subscribe はこのインスタンスの変更を外部へ通知する補助機能です。archive(時刻) は指定時刻より前の履歴を削除し、現状と重複防止用の ID は保持します。
