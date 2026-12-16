# Discord Bot の移行確認

## 統合経路

[予報通知ホスト](../examples/discord-forecast.mjs) は [定期実行用 Program](../examples/scheduled-program.mjs) に SQLite、回数予算、現在の権限検査、Discord への送信を接続する例です。スケジュールを作成できるのは信頼されたホストに限ります。登録した forecast ハンドラーを起動する前に以下を指定します。

- clock は専用の Job テーブルを持つ Scheduler、db は単一の書き込み元が所有する SQLite ストアです。
- runtime はホストの隔離環境、weather は天気 Tool、provider と model は単発推論の接続先です。budget は model というキーの要求回数枠を持ちます。費用の見積もりや精算とは別に試行数を記録します。
- allow(data, method, signal) は作成者と Bot の現在の権限を確認します。send(channel, payload, signal) は送信先の再確認と実際の配送を担当し、送信成功を確認できた場合だけ正常終了します。
- 予約データの owner と channel はホストが認証済みの情報から決めます。任意のコードや自由入力を送信先の決定に使用しません。

```js
clock.schedule({
  type: "forecast",
  data: { owner: userId, channel: channelId, city: "Yokohama" },
  cron: "0 7 * * *",
  timezone: "Asia/Tokyo",
  overlap: "skip",
  missed: "latest",
  gracePeriod: 86_400_000
});
```

確定済みの通知日は Program の状態で確認します。さらに、同じ予約・作成者・チャンネル・予報日について、ホストは送信前に forecast-deliveries に unknown を書き、成功時に sent に更新します。送信済みでも状態保存に失敗し得ます。記録があれば同じ日の推論と配送を止めます。unknown には未送信の可能性もあるため、Discord と実行 ID を照合するまで自動で再送しません。記録の保持期間と手動解決はホストが管理します。

## 移行前の確認

1. 旧 DB は整合したバックアップから読み取ります。WAL の未反映分を含む複製を用意し、別スキーマの DB を storage-sqlite で直接開きません。新しい保存先を作成し、サーバー設定、モデル、記憶の出所・利用同意・削除状態、利用量、未確定の費用、予約、通知履歴、Program 状態を突き合わせます。
2. 保存済みコードごとに入力、出力、例外、権限と状態キーを照合します。例えば従来の current.condition と current.temp_c は新しい天気 Tool では condition と temperature です。[変換例](../examples/weather-compat.mjs) はこの形式を参照する Program のみに適用します。全フィールド、検索結果、他の Action との互換性は個別に確認します。QuickJS で前置される input と tools の名前衝突や文字数上限にも注意してください。
3. 予約ごとに所有者、送信先、タイムゾーン、次回日時、停止状態、期限、Agent 使用許可を照合します。既に実行中だった回と到達不明の通知は自動実行対象から除きます。新規に再登録すると予約 ID が変わるため、旧 ID と配送記録の対応を維持します。
4. 専用環境で隔離サービス、通信制限、停止、実 Provider の費用、テストチャンネルの閲覧権限、非公開応答、予約取消、通知の到達を確認します。通常の試験は実サービスに接続しません。
5. 切り替え時は旧ホストの受付と送信を停止し、実行中の処理を照合して差分を反映します。新旧を同時に配送可能にしません。切り戻し時も新ホストを停止し、送信済み・不明の記録を旧側と照合してから再開します。

## 再現手順

`npm ci --ignore-scripts` と `npm run check` で、Discord の直接コマンド、検索・ページ取得、予約、権限失効、予算不足、配送不明時の停止と再起動を試験します。テスト専用の子プロセスを送信処理で強制終了します。通常の試験は Program の呼び出しを模擬します。

対応する QuickJS 管理サービスのあるホストでは `node tests/forecast-quickjs.mjs /run/example/sandbox.sock` を実行します。パスはホストの設定に合わせます。SQLite の再オープン、実際の Program、旧天気データ変換を確認します。天気と推論は公式アダプターへの模擬応答、Discord 送信はメモリ上の記録です。本番データは使用しません。
