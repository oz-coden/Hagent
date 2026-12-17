# @hagent/accounting

モデル要求またはホストが明示した操作ごとに、使用量・原価・実行状態を記録します。標準ではメモリ上で動作します。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/accounting
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { accounting } from '@hagent/accounting'; console.log(typeof accounting)"
```

## 使用例

最初の例では、利用するモデルの Provider を `provider` として用意します。返された `metered` を Core の `run` に渡すと、モデルへの要求ごとに会計処理が走ります。

```js
import { accounting } from "@hagent/accounting";

const ledger = accounting();
const metered = ledger.wrap(provider, (model) => ({
  limits: [
    { key: "user:42", calls: 1000 },
    { key: "user:42/day:" + new Date().toISOString().slice(0, 10), cost: 8000 },
    { key: "task:7", tokens: 4000 },
    { key: "model:" + model },
  ],
  price({ inputTokens, outputTokens }) {
    // ホスト独自の整数単位による例示用の単価
    if (inputTokens === undefined || outputTokens === undefined) return undefined;
    return inputTokens + 3 * outputTokens;
  },
}));
// Core の run に provider: metered を渡す
```

## 枠の設定

`wrap` の第 2 引数には固定の設定またはモデル名から設定を返す関数を渡せます。毎回、親と子を含むすべての枠を指定します。同じ key の記録を集計し、1 つでも指定項目が上限以上または不明なら、送信前に BudgetExceeded を投げます。Core では failed の error として受け取ります。枠の選択・一貫した上限・期間の境界はホストの責任です。金額や回数には非負の安全な整数を使用します。

判定と開始記録は同じ JavaScript スレッドで同期的に処理します。送信を開始した要求は失敗・取消でも 1 回です。拒否された要求は数えません。使用量・原価に上限がある場合、その値が未確定の先行要求も次の要求を止めます。回数だけの枠では並行実行が可能です。**使用量と原価は実行後に判明するため、最後の 1 回で上限を超えることがあります。** 実際の請求額を保証するものではありません。

## 記録の読み方

- `records(key?)` で個別の記録を取得します。status は Provider の要求単位です。後続の Tool で失敗した Run でも、それ以前の要求が completed のまま残ります。
- usageState は missing / provisional / final です。スナップショットは最後の値を使い、加算しません。総数は totalTokens を優先し、なければ入力・出力の両方が揃った場合に加算します。総数不明、失敗・取消時の報告、実行中の値は provisional です。
- costState は missing / final です。正常に終了し使用量の報告があった場合に price を呼びます。単価不明時は undefined を返します。確定はホスト基準であり、請求書との一致を示しません。
- `totals(key?)` の tokens・cost はそれぞれ未確定分があると undefined です。knownTokens・knownCost は確定分の小計、unknownTokens・unknownCost は該当する未確定件数です。キー省略時は全体を各 1 件として数えます。
- 永続化には `accounting(db.table<Charge>("charges"))` を使います。台帳の所有者は 1 インスタンスに限定してください。初期化時に残っていた running は interrupted になります。`settle(id, {usage, cost})` で照合後に未確定項目を個別に確定できます。確定済み項目の上書きは拒否します。

モデル以外の操作も同じ台帳に加えられます。次の例では先ほど作成した `ledger` と、ホストが用意した非同期の検索関数 `lookup` を使い、実行回数と原価を管理します。

```js
const id = ledger.begin("lookup", [{ key: "tool:lookup", calls: 20 }]);
try {
  await lookup();
} catch (error) {
  ledger.finish(id, "failed");
  throw error;
}
ledger.finish(id, "completed", { cost: 5 });
```

トークンを消費しない操作であるとホストが確認できる場合は `usage: { totalTokens: 0 }` を明示できます。

## 複数枠の予約

```js
import { createBudget } from "@hagent/accounting";

const budget = createBudget([
  { key: "monthly", mode: "reserve", unit: "credits", limit: 1000,
    period: "month", thresholds: [0.8] },
  { key: "turn", mode: "current", unit: "requests", limit: 5 }
], { onEvent: event => console.log(event.type, event.key) });

const reservation = budget.reserve({ monthly: 2, turn: 1 });
if (reservation.ok) {
  // 実際の消費量が判明した時点で全枠を精算する例
  budget.settle(reservation.id, { monthly: 1, turn: 1 });
}
```

Provider 用の accounting().wrap とは独立しています。ホストが各試行の前後で呼び出します。金額はマイクロドルなどの非負の安全な整数で表します。current は確定値が上限以上なら拒否し、reserve は未精算の予約と今回の見積も加えて判定します。実費が見積を上回る場合は超過も記録します。未送信が確実なら release(id)、消費不明なら pending() に残し、後で settle します。

期間は UTC の day、week（月曜開始）、month、never（既定）、ミリ秒の { start, end }（終了を含まない）、または時刻から期間 ID を返す純粋関数です。未精算額は期間を越えて拘束され、精算額は予約時の期間に記録されます。balances() は現在の集計、history() は過去を含む期間別集計です。

onEvent は確定値が閾値を超えるか到達すると threshold を各期間で一度ずつ通知し、100% では exhausted も通知します。拒否時は rejected、新期間で最初の予約が成立した時点で reset を通知します。通知失敗は処理に影響せず、再送しません。

既定はメモリ保存です。再起動に備える場合は専用の SQLite テーブルを `store: db.table("budgets")` として渡します。単一書き込み元で、全枠を一つのレコードとして保存します。保存済みの枠のキーと単位を維持してください。期間別集計は自動削除されません。

## 集計と明細の保存

単一の台帳が保存先を所有します。起動時に集計を復元し、以後は変更分を反映します。totals() と予算判定は明細を走査しません。上限のない key も集計されます。ユーザー別、モデル別の原価は上の例でそれぞれ `ledger.totals("user:42")`、`ledger.totals("model:" + model)` から取得できます。

通常の accounting は明細を残します。保存量を抑える場合は専用の空のテーブルで `compactAccounting(db.table("compact-charges"))` を開始し、再起動後も同じ方式で開きます。TypeScript のテーブル型引数は CompactRow です。使用量と原価が両方確定した終了済み明細を、全体と各 key の累計に同一トランザクションで移します。移した明細は records() に含まれず再精算できません。価格を設定しない場合など未確定項目が残る明細は保持されます。個別タスクを key に指定するとその数だけ集計行が増えます。

wrap のプランに onMeasure を指定すると、予算判定後のモデル要求をモデル名と結果だけで通知します。任意の統計用で、通知先の失敗は会計処理に影響しません。

## 利用者ごとの枠と集計

次は認証済みの利用者 ID、Identity のインスタンス、Provider を受け取るホスト関数です。日時は UTC で月を区切ります。

```js
import { accounting, userLimits } from "@hagent/accounting";

const ledger = accounting(); // ホストで共有
function forUser(provider, accounts, userId) {
  return ledger.wrap(provider, () => ({
    limits: userLimits({
      userId, allowance: accounts.allowance,
      period: new Date().toISOString().slice(0, 7),
      host: [{ key: "host", calls: 10000 }],
    }),
  }));
}
```

要求のたびに calls、tokens、cost の割当を取得します。別名は keys に 3 項目の対応を指定します。未設定と unlimited は個人の制限なし、0 は拒否です。ホスト上限は全員に適用します。原価を制限するときは price または事後精算が必要です。

period を省くと累積、interfaceId を省くと全 Interface 共通の枠です。指定するとその組み合わせで制限し、累積と指定した各軸の小計も記録します。途中から加えた軸の過去分は復元できません。ロール名をキーに含めず、変更前の消費も引き継ぎます。

閲覧権限を確認した後で `ledger.totalsForUsers(accounts.memberIds(["staff"]), { period: "2026-12" })` を呼ぶと、現在の所属者の対象月の合計を取得できます。重複 ID は一度だけ数え、未確定分は totals と同じ形式で返します。

## 用途別のレポートとポイント

`usageReport(ledger, { timezone, costUnit, pointUnit, tools, limits })` は利用者 ID の配列、公開ポリシー、集計条件を受け取る関数を返します。利用者は `userLimits` のキーで特定します。ID の重複は除きます。空配列は対象なし、`undefined` は未帰属の処理を含む全体です。全体へのアクセスは管理者の権限を確認してから許可します。

- `fields` は calls、input、output、tokens、cost、points、tools、limits から選びます。上限は対応する指標の公開も必要です。`axes` は interfaceId、provider、model、purpose、trigger から選びます。非公開の軸での集計と絞り込みは拒否します。
- `month` は指定タイムゾーンでの要求開始月（YYYY-MM、既定は当月）、または all です。`by` で内訳を、`filter` で公開軸の一致条件を指定します。モデルは要求のラベル、それ以外は Plan の tags で記録します。要約・記憶抽出も対象 Provider をラップして計測します。tags に本文や秘密情報を含めないでください。
- `tools` は Metrics の history など、対象期間を網羅する実行記録を返す任意の関数です。dimensions.user に利用者 ID を、その他の軸にもモデル要求と共通の名前を使います。上限判定には使用しません。
- 合計は確定分、Missing で終わる値は未確定の件数です。集約済みの台帳では、明細を復元できないときに incomplete を返し、累計など算出可能な値だけを返します。月別・用途別の分析には明細の保持が必要です。

Plan の `points(usage, model)` が返す非負の安全な整数を、API 原価とは別に記録します。使用量が未報告なら usage は undefined です。未確定分は `settle(id, {points})` で精算できます。手動で開始し、圧縮台帳でもポイント精算を待つ場合は begin の第 4 引数に true を指定します。

`Limit.points` または `userLimits` の pointsKey を設定すると、開始前にそのキーの確定消費量を判定します。上限到達時や未確定の要求がある場合は新たな要求を拒否します。既存データにポイントのないキーは未確定になるため、導入時には新しい期間キーなどを使用してください。実行後に決まる消費で上限を超える場合があります。残高の販売、入金、返金はホストが管理します。

## 障害後の照合と訂正

台帳は引き続き単一の書き手が所有します。ホストが認証・認可した管理操作だけを接続してください。実行状態、送信状態、使用量、原価、ポイントは独立です。失敗や取消だけから料金をゼロと推定しません。

```js
import { accounting, chargeRevision } from "@hagent/accounting";

const ledger = accounting();
const id = ledger.begin("model", [
  { key: "project", cost: 1000, unresolved: "reserve" }
], undefined, true, {
  operationId: "request-17", provider: "example",
  estimate: { cost: 50, points: 5 }
});
ledger.mark(id, "sending");
// 送信後に応答を確認できなかった場合
ledger.finish(id, "failed");
ledger.reconcile({
  id, changeId: "invoice-17", actor: "billing-worker", reason: "statement",
  source: "provider", requestId: "external-17", submission: "accepted",
  values: { tokens: 120, cost: 40, points: 4 }
});
const original = ledger.records().find(row => row.id === id);
ledger.correct({
  id, changeId: "credit-17", revision: chargeRevision(original), actor: "operator", reason: "credit",
  source: "manual", values: { cost: 30 }
});
```

- begin の第 5 引数を渡すと送信状態は unsent です。要求ごとに一意の operationId を指定します。受付確認時は mark(id, "accepted", requestId) を呼びます。sending のまま終了・中断した記録は unknown になります。wrap では Plan.tracking() が要求単位の情報を、任意の Plan.requestId(reply) が外部 ID を返します。応答前に失われた ID は自動復元できません。
- 見積額は確定額の合計に含みません。unresolved は未確定時に拒否する block が既定です。reserve は未確定分と今回の見積を合算し、見積不足なら拒否します。allow は既知分だけ、関数はキーと指標ごとに可否を判定します。実費が見積を超えることがあります。
- outstanding(ageMs) は開始から指定時間が経過した終了済みの未解決明細を返します。recover(lookup) は明細ごとにホストの照合関数を呼び、結果がない場合は保留します。個別エラーは failed となり、後続の照合を継続します。実行周期はホストが決めます。pauseRecovery と resumeRecovery はこのインスタンスの照合・訂正を制御します。
- decodeReviews(text, format, actor, reason) の結果を 1 行ずつ reconcile に渡せます。json は id、changeId、values を持つ配列、csv は引用符なしでヘッダーが `id,changeId,tokens,cost,points` の形式です。独自明細はホストで変換し、提供元・外部 ID・通貨と単位の一致を確認してください。複数行を一括で確定する処理ではありません。
- reconcile は未確定値を補完し、correct は指定した指標を新しい絶対値に変更します。訂正対象の明細を読み取った時点で `chargeRevision(row)` を取得し、訂正時の revision に指定します。照合・訂正に加え、finish 後に settle で値を変更した場合も版が進みます。古い版が拒否された場合は差分を確認し、訂正内容を再評価してください。版だけを更新した自動再送は避けてください。トークン内訳が必要なら input と output を同時に渡します。tokens だけの訂正は合計だけを保存します。原価とポイントは独立し、recalculatePoints を設定した場合は原価訂正時にポイントを再計算できます。
- accounting または compactAccounting の第 2 引数で authorize、audit、maxUnknown（キー・指標別の未確定件数）、overdueMs と onOverdue（recover 時の長期未解決通知）を設定できます。subscribe で確定した照合・訂正イベントを購読できます。authorize は新しい照合・訂正 API に適用します。従来の settle や管理 API へのアクセスはホストで制限してください。
- 操作者、理由、変更前後の数値と差額を明細と同時に保存します。理由には機密情報を含めないでください。外部の監査先への送信は補助的で、保存と同じトランザクションにはなりません。archiveReviews(時刻) は指定時刻より前の詳細を消去し、再適用防止用 ID を保持します。必要な履歴を退避してから実行してください。
- compactAccounting では追跡・照合履歴を持つ明細を集約対象から除きます。以前に集約して破棄した明細は個別に訂正できません。

旧形式のデータでは過去の settle 回数を 0 と扱い、既存の訂正履歴とアーカイブ件数を引き継ぎます。移行前に作成した未送信の訂正案は、最新の明細と照合し直してください。

## 既存の料金台帳との統合

既存DBの書き込みロック内で `reservationBlock(estimate, budgets)` を使うと、超過する最初のキーを返します。各予算の used と limit、見積額は同一単位の有限非負数です。limit の省略は無制限、0 は上限ゼロです。通貨の丸めはホストが決めます。

`settlement` は送信結果を確定、解放、未確定に分類します。重複はプロバイダーと生成IDで照合し、canonicalCost は元の未確定行だけに反映します。`recoverReservation` は再起動時に未送信と送信済みを区別し、`reconcileReservation` は未確定行の照合に使います。DBの更新と監査記録は同じトランザクションに含めます。

`meteredRequest` は各試行に予約IDを付与し、アダプターの送信・生成ID取得・結果記録をホストに通知します。アダプターは失敗時も記録を残し、結果不明のまま予約を解放しないでください。
