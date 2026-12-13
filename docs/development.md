# 開発ガイド

## 構成

[ローカルホスト](../apps/local/main.mjs) が Provider、Tool、Interface を組み合わせます。Core はいずれの拡張も import しません。各拡張は同一版の Core に依存し、storage-sqlite は service-runtime の型も利用します。Tool の実装には入出力画面を渡しません。

[公開型](../packages/core/src/types.ts) と [外部利用例](../tests/consumer.ts) を参照してください。単独実行は createAgent、複数の Agent で待機列、資源ロック、Provider の冷却を共有する場合は createRuntime を使います。接続、環境変数の取得、停止はホストの責任です。

## 実行

1. run は Handle を同期的に返します。result は失敗時も終端状態に解決します。on で進捗を購読し、戻り値で解除します。機密を含み得る onText は本人向けの暫定出力です。完了時は result を正本にします。
2. 既定では全体4枠、背景3枠、待機80件です。同じ scope と lane の処理を直列化します。lane 省略時は session、次に実行 ID を使います。待機60秒、実行180秒、通信60秒、Tool 15秒、承認90秒です。子の時計は各開始境界で親の取消と単調時計上の期限も確認します。待機期限は実行時計への切り替え前に検査します。未回収の Promise があれば解決まで枠を維持します。同期的にブロックする拡張を強制停止することはできません。
3. 既定の上限は24試行、10周、合計30呼び出し、1回8件、並列8件、出力8,192トークンです。並列数は Run 内の上限です。個別期限で待機を打ち切っても未完了の処理が残るときは、同じ Run の未開始分を保留せず limit として返し、以後は生成専用にします。残り1試行も生成専用です。Tool の結果は1件18,000、合計150,000 UTF-16単位で、JSON 化した実長を使います。
4. 確定回答は done、出力上限で中断した本文は limited です。failed、cancelled、timeout では code を確認します。pending や operations 内の unknown は記録先での照合が必要です。自動再実行を避けてください。利用量は試行ごとに更新し、欠測とゼロを区別します。
5. ホストが履歴を渡す場合は認証済み identity と完全な Tool 対を維持します。ephemeral は入力履歴、prepare、履歴出力を抑止します。プレビューは同じセッションの直近6往復の確定本文のみを再利用します。Web は履歴の各依頼について現時点の閲覧権と保存期限を確認します。後続回答による引用を考慮し、1件でも確認できないときは会話の履歴全体を破棄します。履歴付きの Request に authorizeHistory を渡すと、Core が各試行の送信前にも照会し、許可を確認できない場合は送信を中止します。実行中の継続情報と試行証拠を履歴に入れません。

## 拡張の信頼境界

- Provider は1試行1送信です。モデル、入力、保持条件、選択方法、オプションの不一致は送信前に停止します。代替経路はホストが明示した順だけを使用します。Tool 往復・部分表示後の切替は行いません。502、503、504 の再試行は既定で0回です。
- OpenAI の対応範囲は [モデル名検査](../packages/provider-openai/src/index.ts) を参照してください。テキストと引用のみを送ります。任意の URL、追加パラメーター、添付、サーバー側 Tool は扱いません。Responses の暗号化された推論項目は同じ実行・モデル・入力の継続に限りメモリ内で再利用します。Chat のストリームは終了理由と終端マーカーを要求します。失敗イベントでも生成 ID と有効な計数を保持し、別の生成 ID が現れた場合は同じ試行に数値を混ぜず照合待ちにします。
- Tool は信頼済みのコードと閉じた object Schema を使います。不正定義、同名の全候補、依存不足は issues で診断します。prepare、commit、reveal の各段階で権限を確認し、閲覧不可なら本文を伏せます。実行済みの事実は変えません。
- 効果を伴う Tool の使用には永続 Journal と明示認可が必要です。Core が計画を固定し、系列・資源を排他し、所有権、必要な承認、世代、権限を確認します。start の保存を待ち、取消・期限・世代・権限を再検査してから perform に入ります。明確な開始拒否は rejected、記録結果不明は例外で伝えます。成功には検証済みの receipt が必要です。外部受理の実証はアダプターの責任です。進入後の例外や保存結果不明では再試行を止めます。
- 開発モードは storage-sqlite の永続 Journal を使用します。durable を偽って設定しないでください。試験用の模擬記録先は製品利用できません。Web と CLI のプレビューは pureOnly で起動します。プレビュー用 Agent には特権付きの prepare や非公開情報を注入しないでください。

## 開発モード

[開発ホスト](../apps/development/server.mjs) は一つの開発Agentを管理します。Webのdevelopmentモードは `handle.admitted` が成功してから受付を確定します。実行結果には、試行単位の記録と権限を確認済みのコマンド結果が含まれます。ストレージは実行主体、基準版、構成、モデルに対応する名前空間で照会します。同時書き込みを避けるためSQLiteファイルを排他的に開きます。既存ファイルを同一プロセスからSQLite以外で開閉するとPOSIXロックが解除され得ます。新規ファイルだけを排他的に作成し、既存ファイルの検査には lstat を使用します。

開発用の `RecordSink.finalize` は終端イベントの通知前に呼ばれます。Serviceが差分を回収し、Storageがイベント、結果種別、エラーコード、回答、パッチを同じトランザクションで保存します。応答が失われた場合は同じ依頼とRunの確定記録を照合します。未確定なら `pending / archive` のみを通知し、同じ連番で保留を記録します。settlingの保存後に中断し、確定記録がないRunは再起動時に要照合になります。通常の変更なしの回答は `done` で、パッチはありません。

[Workspace](../packages/tool-workspace/src/index.ts) は承認前に編集内容とダイジェストを固定し、元ファイルへの書き戻しを行わずにメモリ上のコピーを交換します。ソースは同梱のPythonヘルパーからLinux x64のopenat2で取り込みます。ホストGitは専用の一時ディレクトリだけで差分を生成します。登録コマンドは同じコピーから毎回新しいコンテナを作成し、実行前の再認可と終了後の削除を行います。起動条件と保管上の注意は[Ubuntuの手順](ubuntu.md)を確認してください。

CLIから利用するには、同じWorkspaceとStoreをdevelopmentAgentに渡し、承認にterminalApproval()、端末の起動にterminal(agent, {session, scope, principal, once, developmentIntent})を使います。呼び出し側が発行した依頼ごとに異なるIDを指定し、終了後にstore.lookupとstore.patchで結果を取得します。

## 開発と梱包

```bash
npm ci --ignore-scripts
npm run check
npx --no playwright install chromium --only-shell
npm run test:browser
```

既存の Chromium を使う場合は CHROMIUM_PATH に絶対パスを設定します。npm run check は tsc -b、node:test、npm pack、外部利用検査の順です。整形には同梱の Prettier を使います。CI は Ubuntu で一度作った候補を Windows と別の Node 系列に渡します。artifacts/manifest.json に版、依存、Git の識別子、SHA-256 と SHA-512 SRI を記録します。手元で候補を特定する際はコミット済みのクリーンな作業木で実行してください。タグ作成や公開は独立した工程です。
