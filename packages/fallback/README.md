# @hagent/fallback

複数の処理から候補を選ぶ独立パッケージです。入力と出力の型は全候補で揃えます。Core、Accounting、Cache は任意です。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/fallback
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { createFallback } from '@hagent/fallback'; console.log(typeof createFallback)"
```

## 使用例

```ts
import { createFallback, retryAfter } from "@hagent/fallback";

const lookup = createFallback<string, string>([
  { id: "primary", run: async () => { throw new Response(null, {
    status: 429, headers: { "Retry-After": "30" }
  }) } },
  { id: "backup", run: query => query.toUpperCase() }
], {
  strategy: "priority",
  decide(error) {
    if (error instanceof Response && error.status === 429) {
      const until = retryAfter(error.headers.get("Retry-After"));
      return { next: true, reason: "rate-limit",
        ...(until !== undefined && { unavailableUntil: until }) };
    }
    return { next: false, reason: "failed" };
  }
});
await lookup.run("example");
```

- priority は登録順、round-robin は毎回先頭候補を次へ進めます。独自関数には利用可能な ID 配列と入力を渡し、試す順の ID 配列を受け取ります。重複や対象外の ID は実行前に拒否します。
- run の第2引数は AbortSignal です。候補も同じシグナルを受け取り、協調して停止します。取消時は後続候補に進みません。
- decide の省略時は最初の実行例外をそのまま送出します。明示的に next を true にした場合だけ別候補を試します。同じ候補を一度の run で繰り返しません。副作用の有無や費用の精算は候補側で扱います。
- unavailableUntil と defer(id, timestamp) はインスタンス全体に適用されます。時刻は Unix ミリ秒です。個人の利用枠不足には retryAt だけを指定します。disable(id) は手動停止、enable(id) は停止と待機の解除、status() は状態一覧です。待機と巡回位置はメモリ上に保持します。
- 候補が尽きたときの FallbackError.attempts は失敗・除外の理由、retryAt は判明した再開候補時刻の最小値です。実行の再予約は行いません。reason には公開可能な情報だけを指定してください。

## リクエスト単位の経路選択

`runCandidates(models, signal, {run, next, reason, switching})` は配列順に候補を試し、最後の失敗をそのまま伝えます。next は副作用や請求状態を考慮して継続可否を返します。呼び出し単位で状態を分離し、同一モデルの別設定も個別に扱います。

`retryRequest({retries, signal, run, delay})` の run は 0 起点の試行番号と preventRetry を受け取ります。delay は待機時間（ミリ秒）または再試行しない場合に undefined を返します。予算拒否などは preventRetry() でその要求の再試行を止めます。

候補切替中に取り消した場合は次の候補を実行しません。試行中の取消後に結果が返った場合も、呼び出し元には取消理由を伝えます。送信済みのリクエストの成否や費用は別途記録してください。
