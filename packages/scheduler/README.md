# @hagent/scheduler

Node.js 用の単一ホスト・単一書き込み元のスケジューラです。Core、Discord、モデルは不要です。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/scheduler
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { scheduler } from '@hagent/scheduler'; console.log(typeof scheduler)"
```

## 使用例

```js
import { scheduler } from "@hagent/scheduler";
const clock = scheduler({ onEvent: e => console.log(e.status), onError: console.error });
clock.register("notify", ({ data }) => console.log(data));
clock.schedule({ type: "notify", data: "休憩", after: 3000 });
clock.start();
```

時刻は Unix ミリ秒、間隔もミリ秒です。at、after、every、cron のいずれか一つを指定します。cron は5フィールド、timezone は既定で UTC です。every は startAt があればそこを初回、なければ登録時刻から一間隔後を初回とします。定期予約の startAt と endAt は境界を含み、count はスキップを含む予定回数です。手動 runNow は予定回数を消費しません。

- overlap は skip（既定）、queue、parallel、coalesce。queue と parallel の負荷は登録側で制御してください。
- 復旧時の missed は latest（既定）、skip、all。gracePeriod は最大遅延です。all は明示的な parallel 以外では復旧分を順に流します。大量の実行が発生し得ます。
- get、list、update（設定全体の置換）、pause、resume、cancel、delete、runNow、history を提供します。停止は協調的です。ハンドラーは signal を確認してください。stop は新規起動を止めて実行中の処理を待ちます。
- store は専用の Map または sqlite の table です。起動時は処理名を再登録して start を呼びます。永続化するデータには JSON で往復できる値を使用します。実行前に started を保存し、復旧時の未終了分は interrupted として残します。自動再試行はありません。外部操作の成否は利用側で照合します。
- historyLimit は予約ごとに既定100件、retention は履歴の保持期間です。saveOutput は既定で無効です。履歴やエラーに含まれる情報と完了済み予約の削除はホストで管理します。通知先のエラーは onError へ渡します。

一時停止中の runNow は指定した1回だけを実行し、停止状態と待機列を維持します。実行中の処理があれば Busy で拒否します。gracePeriod は予定の取り込み時と実行枠の割り当て時に検査し、待機時間を含む遅延が上限を超えると skipped にします。上限と一致する場合は実行できます。

stop 後の resume は保存済みの一時停止状態を変更せずに例外を返します。再起動時は同じ保存先を使って新しい Scheduler を作成してください。

最終回の実行中に一時停止した場合、処理が終了しても paused を保ちます。再開時に実行中・待機中・次回予定のいずれもなければ done に移り、終了済みの回は再実行しません。
