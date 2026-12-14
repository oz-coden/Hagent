# モデル経路、会計、記憶とWebの利用手順

## 外部送信なしで試す

[Studioのデモ](studio.md)でログインします。「記憶」に短い開発方針を追加し、検索結果から1件を添付して依頼します。デモは固定の応答を返します。「使用量」と各依頼の詳細で仮想の原価を確認できます。

リポジトリのルートで `npm ci --ignore-scripts`、`npm run build` の順に実行した後、次の試験でサービス連携を再現できます。外部の鍵や実際の通信は不要です。

```bash
node --test tests/router-web.test.mjs tests/services.test.mjs
```

## Studioの経路設定

外部に送信できるプロジェクトだけで有効にします。依頼、添付した記憶、履歴、ソース、コマンド出力、検索・取得結果がモデルに渡り得ます。検索語、URL、座標は各サービスにも送信されます。承認済みのモデルと送信先を選び、供給元でも課金上限を設定してください。

1. Studioを停止し、状態ディレクトリ全体をバックアップします。初回起動でSQLiteに列と表が追加されます。旧版に戻すときは対応するバックアップを使用します。
2. `apps/studio/example.json` を私有ディレクトリに複製し、`root` を専用プロジェクトの絶対パスに変更します。既存プロジェクトではIDと状態ディレクトリを維持します。
3. 以下は `projects` の1要素に追加・置換する部分です。例示のモデル名、供給元名と単価は仮の値です。実際の許可リスト、対応能力、契約料金を確認して置き換えます。既存のトークン枠と月・依頼の金額枠も設定します。

```json
{
  "exportToOpenRouter": true,
  "models": [
    {
      "id": "primary", "api": "openrouter", "model": "example/text",
      "only": ["example"], "fallback": ["secondary"],
      "priceCaps": {"prompt":"1","completion":"2","request":"0","image":"0"},
      "inputPerK": 1000, "outputPerK": 2000, "requestMicros": 0
    },
    {
      "id": "secondary", "api": "openrouter", "model": "other/text",
      "priceCaps": {"prompt":"2","completion":"4","request":"0","image":"0"},
      "inputPerK": 2000, "outputPerK": 4000
    }
  ]
}
```

4. ホストの環境に `OPENROUTER_API_KEY` を渡し、[Studioの起動環境](studio.md)で `npm run studio -- /absolute/path/projects.json` を実行します。鍵を設定ファイル、作業コピー、ブラウザに入れないでください。OpenAI経路には別途 `exportToOpenAI` と `OPENAI_API_KEY` が必要です。
5. ブラウザで経路と自動切替先を確認して送信します。固定する場合は `fallback` を省略します。候補は列挙順で、別の候補列には再帰しません。デモと実通信は同じ候補列に入れられません。切替はレート制限や一部の一時障害に限ります。本文表示後、Tool操作後、固有の継続中は停止します。先行試行の未確定予約を残したまま次の試行を予約します。

OpenRouterはテキスト、引用、関数Toolに対応します。`only` と `ignore` は省略可能です。経路ごとに収集拒否、ZDR、保存禁止、パラメーター必須、上流の自動切替禁止と4軸の価格上限を送ります。`priceCaps` は十進文字列で、入力・出力は100万トークン、要求と画像は各1件あたりの米ドルです。ローカルの `inputPerK` と `outputPerK` は千トークンあたりのマイクロ米ドルです。供給元内の実際の保持・削除はホストから検証できません。

## Webの追加

同じプロジェクトに必要な項目を追加します。検索は `TAVILY_API_KEY` を使います。取得専用なら `search` と検索枠を削除し、`direct` に許可する正規化済みHTTPS URLを列挙します。天気は `weather: true`、`OPENWEATHER_API_KEY` と `service` が `weather` の枠を追加します。これらはホスト側の通信で、コマンドのネットワーク設定と独立です。

```json
{
  "exportToWeb": true,
  "web": {"search":true,"pages":true,"domains":["docs.example.org"],"direct":[]},
  "services": [
    {"service":"web_search","minute":3,"day":20,"principalDay":10,"scopeDay":20,"taskDay":20,"month":100,"monthlyMicros":100000,"requestMicros":0,"unitMicros":1000,"maxUnits":1},
    {"service":"web_fetch","minute":5,"day":50,"principalDay":50,"scopeDay":50,"taskDay":50,"month":300,"monthlyMicros":0,"requestMicros":0,"unitMicros":0,"maxUnits":1}
  ]
}
```

- `domains` は完全一致です。省略・空配列はドメインの追加制限を設けません。検索先の絞り込みは受信時に適用します。生の全結果のうち1件でも不許可・不正なら一括拒否します。空配列は0件の成功です。取得対象は同じ依頼で返した先頭5件のURLまたは `direct` で、いずれもドメイン制限を適用します。
- 標準通信は公開HTTPS、DNS全件検査、接続IP固定、証明書検証を要求します。転送、圧縮、1 MiB超、UTF-8以外の不正なバイト列を拒否します。ページはHTMLから簡易抽出したテキストまたはプレーンテキストを最大14,000 UTF-16単位で渡します。外部の文面は非信頼データです。機密情報を扱うプロジェクトでは送信範囲とネットワーク隔離を別途管理してください。
- サービスごとに直近60秒（左端を含む）、UTC日全体・主体・scope・task、UTC月を一括判定します。task未指定は共通枠です。回数枠0は停止です。失敗も回数に含みます。金額予約は `requestMicros + unitMicros × max(maxUnits, minimumUnits)` です。ページ取得・天気は最低1単位を予約し、成功時に1単位を精算します。両単価が0なら月額0でも回数枠の範囲で使えます。検索の実績は報告クレジットです。変動するサービスの `maxUnits` は予約見積なので、契約に応じた上限を設定してください。0は停止指定になりません。従量単価があるときの欠測や中断は保留します。DBを分けたプロジェクト間では枠を共有しません。
- 例として、12月末UTCに取得を始め、1月に通常完了した場合、回数・単位・原価は12月分です。未確定の金額予約は1月も残ります。1月に手動精算すると、作成月と解決月の予算で同じ金額を考慮します。月別の予算消費を合算して請求総額にしないでください。

独自Toolでは成功時に必ず消費する既知の最小単位を `EffectTool.minimumUnits` に指定します。省略時は0です。独自の会計実装も `External.take(service, context, minimumUnits)` の第3引数を予約に反映してください。実績0と欠測の `null` は別に扱います。

## 保留と請求調整

金額は整数マイクロ米ドルで、1米ドルは1,000,000です。モデル経路ごとに実額報告を必須にするか、実測トークンによる見積を許すかを選びます。StudioのOpenRouterは実額必須です。超過額も記録します。ローカル予算は送信前の見積制御です。請求額の保証はありません。

モデルのトークンは予約時のUTC月に帰属します。送信許可時に月が変わっていれば、その月の金額残枠を再確認します。足りない場合は送信せず、両予約を解放します。送信後の金額保留は翌月も残り、精算済みの金額は作成月と精算月に各1回まで算入します。

実行記録と管理CLIでは、試行の `state` に加え、使用量の `usageState` と金額の `moneyState` を確認します。一方だけが未確定でも試行は `pending` に残ります。実測欠落・証拠不一致では `tokenHold` と証拠を確認し、重複を示す `linked` があれば参照先の試行で請求を確認します。照合はRunやToolの成否を変更しません。

Studio停止中に同じ `HARGENESS_STATE` で管理者が実行します。`sample` はプロジェクトIDです。結果には利用明細が含まれるため公開しないでください。

```bash
node apps/studio/billing.mjs sample pending
node apps/studio/billing.mjs sample report
node apps/studio/billing.mjs sample report BEFORE_CURSOR
```

1ページ100件です。続きを見るには末尾の `cursor` を渡します。試行ID、サービス、世代IDと請求証跡を照合して、該当する操作だけを実行します。

```bash
node apps/studio/billing.mjs sample confirm ATTEMPT_ID < receipt.json
node apps/studio/billing.mjs sample lookup-openrouter ATTEMPT_ID
node apps/studio/billing.mjs sample adjust ATTEMPT_ID UNIQUE_OPERATION_ID INVOICE_REFERENCE 125
node apps/studio/billing.mjs sample resolve-service TICKET 125 INVOICE_REFERENCE
```

- `confirm` は同じ世代の確認済みEvidenceを受け取ります。例は `{"generation":"gen-example","charge":"reported","usage":{"input":100,"output":20,"cached":null,"reasoning":null,"cost":{"currency":"USD","amount":"0.000125"}}}` です。非課金の確認には同じ世代、`charge` が `none`、根拠の `proof` が必要です。`lookup-openrouter` だけが外部に照会します。自動でモデルを再実行しません。
- 照合は欠測を補います。既知の実モデル・供給元・使用量と内訳・通貨・金額・課金区分は上書きできません。非課金証明と正の原価が混在する明細も拒否します。欠測項目は `null` で表し、ゼロで埋めないでください。成功した照合は同じ入力で再実行できます。矛盾があれば元の証拠と保留を維持して調査してください。
- `adjust` の末尾は訂正後の総額です。世代が不明なときも独立した根拠を確認し、操作ID、理由、旧額、新額、実行者を記録します。同じ操作IDは同じ内容でのみ再実行できます。金額訂正だけでは欠測トークンの予約は解除しません。後で同一世代の使用量を `confirm` すると、調整額・調整月・履歴を維持して使用量を確定します。過去のトークン実測を訂正する機能はありません。
- 旧DBの証拠から世代IDだけを復元できる場合は、元の請求先を確認して `confirm` を使います。不明な経路は自動照会・重複統合の対象外です。世代ID自体がなければ `adjust` で金額だけを訂正でき、未確認の使用量は保留のままです。
- 旧版で金額調整により完了扱いになった試行は、起動時に送信の証拠と使用量を再確認します。入力または出力の実測だけで予約総量に達すると、もう一方が欠測でも `tokenHold` は0になります。この場合も `pending` に表示されるため、世代IDを確認して `confirm` で欠測分を補ってください。調整の再実行は不要です。調整額、精算月、操作履歴は維持されます。未送信の解放、非課金確認済みの試行、重複参照、実測確定済みの試行は再照合の対象外です。旧版で未送信や非課金による解放後に金額を調整した記録では、試行の状態が `finished` のままでも、解放を確認できる未測定分の `usageState` は `released` と表示されます。
- `resolve-service` は外部サービスの保留金額を確定します。開始後の応答不明や応答検査失敗で操作自体が未確定なら、[操作の照合](studio.md)も別途必要です。時間経過を根拠に解放しないでください。

## 長期記憶と外部アプリ

Studioの記憶はプロジェクト内の本人専用です。既定で500件、1件4,000 UTF-16単位です。NFC正規化と前後の空白除去後に同一の本文は再利用します。送信前に選んだ版が変わっていたら再選択します。添付したターンは次回以降の自動文脈から除きます。訂正・削除は過去の回答、パッチ、既送信の内容やバックアップに波及しません。鍵や秘密は保存しないでください。

外部ホストは各パッケージのルートから取り込みます。[型の利用例](../tests/consumer.ts)と[サービス契約](../packages/service-runtime/src/ports.ts)を参照してください。

- `openRouter(options)` が返すProviderと、`webTools(options)` が返すTool列を `createAgent` の `provider`、`model`、`tools` に設定します。鍵、経路、`allowed`、`direct` はホストが管理します。Tool列は依頼ごとに生成します。`transport` の差替えは合成試験用です。
- `openStore({path, owner, namespace, monthlyTokens, runTokens, prices, services, memory})` の `admission`、`journal`、`records`、`accounting`、`external` を同じAgentに渡し、`authorize` で具体操作を認可します。`developmentAgent` はこれらを接続します。`prices.rates` はProvider IDとモデルの組ごとに設定し、同じ課金先では `service` を統一します。`settlement: "reported"` で世代と実額を必須にします。親子依頼は共通の `budgetGroup` と `prices.groupMicros` を指定します。
- `ledger.report/reconcile/adjust` と `services.report/pending/resolve` は管理者用です。直接のサービス呼出しにも同一の `external.take/finish` を使います。複数主体を同じサービス枠に入れる場合は `authorizeService` で主体とサービスを毎回認可します。
- `memory.add/search/update/remove` は認証済みの主体で呼びます。手動追加には公開の来歴がありません。公開元がある場合は本人の原文から `issue` で同一Run・最大60秒・一度限りのハンドルを発行し、`remember` に渡します。共有には `sharedWriter` と `publicOrigin` を接続します。他の読者には同じscope・公開元で現在も許可される抜粋だけを返します。訂正すると共有を解除します。モデルには管理APIやハンドルを渡しません。
- `enable(owner, false)` は記憶の参照・追加を止めます。ホストはオプトアウト時に会話の記録も止めます。`forget` は本人の全件削除です。古いバックアップを復元する前に最新の `deletions` を保全し、復元後の受付前に `restoreDeletions` で再適用します。物理消去や暗号化は別途管理します。

## 通信仕様

[OpenRouterの経路指定](https://openrouter.ai/docs/guides/routing/provider-selection) ｜ [ストリーム終端](https://openrouter.ai/docs/api_reference/streaming#the-final-usage-chunk-chat-completions) ｜ [使用量](https://openrouter.ai/docs/cookbook/administration/usage-accounting) ｜ [世代照会](https://openrouter.ai/docs/api/api-reference/generations/get-generation) ｜ [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search) ｜ [OpenWeather](https://openweathermap.org/current)
