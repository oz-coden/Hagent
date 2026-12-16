# @hagent/metrics

名前と実行結果を受け取り、必要な集計と履歴だけを保存します。単独で利用できます。既定ではメモリ上で種類別の累積件数だけを保持します。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/metrics
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { createMetrics } from '@hagent/metrics'; console.log(typeof createMetrics)"
```

## 使用例

```js
import { createMetrics } from "@hagent/metrics";

const stats = createMetrics({
  groups: [
    { by: [] },
    { by: ["user"] },
    { by: ["model"] },
    { by: ["tool"] },
    { by: ["user", "tool"] },
    { by: ["search"], period: "month" },
  ],
  onError: console.error,
});
const onMeasure = stats.observe({ user: "42" });
onMeasure({ kind: "tool", name: "web_search", status: "completed" });
console.log(stats.totals("tool", { user: "42", tool: "web_search" }));
// { count: 1, completed: 1, failed: 0, cancelled: 0 }
```

各イベントの kind が集計軸、name がその値になります。同名のホスト指定値はイベント側を優先します。指定した軸が揃うグループだけを更新します。期間は all（累積）、day、month から選び、記録時の UTC で区切ります。月別の例は `stats.totals("search", { search: "exa" }, "2026-12")` です。未記録の組み合わせはすべて 0 です。設定追加時の遡及集計はありません。

## 接続先

同じ onMeasure を次の各オプションに渡せます。

| 渡す場所 | kind | 記録する単位 |
| --- | --- | --- |
| Core の run、invokeTool、tryInvokeTool | tool | execute に入った呼び出し。入力不正や権限拒否は除外。出力検証までを含み、モデル用の文字列変換は含みません。 |
| Accounting の wrap のプラン | model | 予算判定を通過した Provider.generate。内部の再送は区別しません。 |
| tavily、brave、exa の生成オプション | search | fetch を試みた検索先ごとの結果。HTTP エラーや応答解析失敗を含みます。 |

キャッシュから応答した場合も Tool は 1 回です。検索先への試行は 0 回です。共有する検索先に固定のユーザー情報を渡すと全利用者が同じ集計に入るため、利用者別の計測には利用者ごとの observer を使ってください。

## 保存

- `history: true` で個別記録も保持します。履歴のみなら `groups: []` を併用します。history() は全件を読みます。履歴、期間、ユーザーなどの異なるキーは自動削除されません。
- SQLite を使う場合は専用の `store: db.table("metrics")` を指定します。単一の書き手で使用し、1 イベント分を batch でまとめて更新します。
- record は保存失敗を投げます。observe は失敗を onError に通知します。実行終了前のプロセス停止や保存失敗で統計は欠け得ます。予算の強制には Accounting を使ってください。

## 現在の所属者で集計する

`createMetrics({ groups: [{ by: ["user", "tool"] }] })` でカウンターを作り、ホストが認証した ID を `stats.observe({ user: userId })` に渡します。閲覧権限を確認してから `stats.totalsForUsers("tool", accounts.memberIds(["staff", "support"]), { tool: "weather" })` で対象者の合計を取得できます。ID の重複は除外されます。第 4 引数は期間（既定は all）です。記録時の集計軸・期間と一致しない組み合わせは 0 件になります。
