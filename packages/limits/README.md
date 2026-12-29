# @hagent/limits

ホストが指定する複数のレート制限と同時実行枠をまとめて判定する Node.js ライブラリです。Core や特定の Interface に依存しません。制限なしで使う場合は keys に空配列を渡せます。指定したキーの規則が見つからないと実行を拒否します。

```sh
npm install @hagent/limits
```

最小構成では、同時に実行したい処理から同じインスタンスを参照します。要求ごとに新しく作ると枠が共有されません。

```js
import { limits } from "@hagent/limits";

const pool = limits({ rules: { model: { concurrent: 1 } } });
console.log(await pool.run({ keys: ["model"] }, () => "ok"));
```

## 利用者ごとのレート制限と待機列

```js
import { limits, LimitError } from "@hagent/limits";

const manager = limits({
  rules(key) {
    if (key === "host") return {
      concurrent: 8, reserved: { interactive: 2 }, lend: false
    };
    if (key.startsWith("user/")) return {
      rate: { kind: "sliding", periodMs: 60000, limit: 10 }
    };
  },
  order: "fair",
  maxQueue: 100,
  maxPerGroup: 4,
});

export async function answer(userId, signal, work) {
  const task = manager.submit({
    keys: ["host", { key: "user/" + userId, cost: 1 }],
    group: userId,
    lane: "interactive",
    wait: 5000,
    signal,
  }, work);
  try {
    return await task.result;
  } catch (error) {
    if (error instanceof LimitError) return { busy: true };
    throw error;
  }
}
```

値は構成例です。ホストが検証済みの利用者、Scope、Interface、モデル、サービス、Tool などからキー、重み、優先度を決めます。管理情報の表示と管理操作の認可もホストの責任です。入力本文や認証情報をキーに含めないでください。

## 実行の単位

- `run(request, work)` は結果の Promise を返します。`submit` は id、result、待機を取り消す cancel を返します。work が受け取る AbortSignal は外部処理にも引き継いでください。待機後の認可はホスト側で実行直前に再確認します。
- 1 回の判定で要求する全キーを同じストアに置きます。実行枠は一括取得し、work が終了するまで保持します。待機中に一部の同時実行枠だけを占有することはありません。外側で確保済みの最後の枠を内側でも待つと進めないため、ネストする場合は別のキーを使います。
- チャット全体は run の外側、モデル要求は Provider の generate、Tool は Core の control でそれぞれ包めます。リポジトリの examples/limits.mjs は合成 Provider でこの構成を実行します。計測と課金は許可された処理の内側で accounting を利用できます。別の台帳や外部サービスとは単一のトランザクションになりません。

## 規則

rules はキーごとのオブジェクトまたは同期関数です。設定しない項目には上限を設けません。関数は副作用なしで、全ワーカーで同じ結果になるようにしてください。

| 設定 | 動作 |
| --- | --- |
| concurrent | 同時実行上限。0 で新しい開始を停止 |
| reserved | lane 別の最低確保枠。合計は concurrent 以下 |
| lend | true なら未使用の予約枠を貸し出す。対象の待機が発生すると次の空きから確保し、実行中の処理は中断しない |
| rate.kind | fixed は Unix 時刻基準の固定窓。offsetMs で境界を調整。sliding は直近 periodMs。bucket は初期満杯で periodMs ごとに refill 単位を連続回復。refill の省略時は構成時の limit |
| rate.limit | 窓内の上限またはバケットの容量。キーごとの cost は正の整数、既定 1 |
| rate.kind が custom | check に時刻、処理、使用量、上限、重み、直近 periodMs の履歴を渡す。allowed と任意の retryAt を返す |
| rate.charge | accepted、started（既定）、completed またはこれらを返す関数 |
| rate.refund | failure、cancelled、unknown ごとに返却の有無を指定 |

accepted はレート枠を確保できた受付時に消費します。レート枠待ちでは確保できた時点まで消費を延期します。started は開始時、completed は実行中に仮予約し、終了時の窓で精算します。既定では completed の失敗・取消を返却し、結果不明は消費します。accepted と started は既定で返却しません。classify でエラーから結果を分類できます。外部で成功した可能性がある場合は unknown として扱ってください。

## 待機と管理

- wait は reject（既定）、queue、上限ミリ秒、または制限理由からいずれかを返す同期関数です。上限を超える重みなど、回復しない条件には期限を指定してください。LimitError.blocks に理由と、判定できる場合に使用量、上限、残量、回復見込み時刻と待ち時間が入ります。
- order は fifo、priority（大きい値から）、fair（group ごとに最近実行した順の逆）、または候補から ID を選ぶ関数です。priority では agingMs 経過ごとに優先度を 1 上げられます。枠の空いた競合候補から選ぶため、一覧の順位は開始順を保証しません。
- inspect() で実行中、待機順位、制限理由、キー別使用量、制限到達数、合計・最大待機時間などを取得します。subscribe はこのインスタンスが観測した変更を通知し、購読解除関数を返します。管理情報はストア全体を含みます。
- cancel(id) は待機だけを取り消します。pause() は新規受付を拒否して待機中の開始を止めます。待機期限は進みます。resume() で再開します。update(key, { concurrent, limit }) は指定した上限を変更し、既存の処理は継続します。reset(key) はレート消費を消去し、実行中の completed の仮予約を維持します。管理操作は非同期です。

## 永続化と復旧

既定の memoryStore はインスタンス内で動作します。共有する場合は同じ store を渡します。

```js
import { DatabaseSync } from "node:sqlite";
import { sqliteStore } from "@hagent/limits";

const db = new DatabaseSync("limits.sqlite");
db.exec("PRAGMA busy_timeout = 1000");
const store = sqliteStore(db, "shared");
```

SQLite は専用接続で BEGIN IMMEDIATE を使い、名前単位で状態を読み書きします。接続の終了はホストが行います。同じ状態を共有するワーカーは規則、時刻基準、保持方針を揃えてください。独自 Store は transaction の同期編集を直列化し、成功時に全体を確定し、例外時に破棄します。組み込みストアは入れ子のトランザクションと Promise を返す編集関数を拒否します。

処理の本体や Promise は保存しません。待機側は pollMs 間隔で再判定し、実行中は leaseMs の約 3 分の 1 ごとに生存を通知します。期限切れの判定は次の操作や inspect で行います。停止したワーカーの待機は取り消し、実行枠は既定で保留します。処理が停止したことを確認してから resolve(id, outcome) で精算してください。expired を release にすると unknown として解放します。通信断や長いイベントループ停止では元の処理が生きている可能性があり、自動解放時に重複実行の危険があります。

組み込みストアは全体を走査し、キー別のカウンターを保持します。高頻度の要求や増え続けるキーには、分割や独自ストアを検討してください。

## セッションの受付と取消

`sessionQueue({gate, capacity, timeoutMs, request, execute})` は既存の `limits()` に接続するプロセス内のキューです。受付中と実行中の合計が capacity に達すると enqueue は null を返します。待機期限 until は絶対時刻（ミリ秒）、実行期限 timeoutMs は入場後の経過時間です。実行中の取消は協調的です。execute は signal を下流へ渡し、処理終了まで枠を保持してください。

```js
import { limits, sessionQueue } from "@hagent/limits";
const queue = sessionQueue({
  gate: limits({ rules: { shared: { concurrent: 2 } } }),
  capacity: 10, timeoutMs: 30000,
  request: () => ({ keys: ["shared"], wait: "queue" }),
  execute: (job, signal) => job.run(signal),
});
const ticket = queue.enqueue({ owner: "local", run: async () => "ok" });
if (ticket) console.log(await ticket.promise);
```

accept と start は同期の保存処理です。例外を投げた場合や Promise を返した場合はジョブを実行しません。すでに開始された非同期の書き込みは取り消せないため、保存は必ず同期的に完了してください。

event と finish は観測用です。同期的に呼び出し、戻り値の完了を待ちません。通知の失敗はジョブの結果に影響しません。finish の第3引数は accept が成功したかを示します。

request、limited、list と cancel の判定関数は同期関数です。Promise を返すとエラーになります。ホストで本人と操作権限を確認し、list と cancel の判定関数が true を返したジョブだけを対象にします。cancel は最初の一致だけを取り消します。
