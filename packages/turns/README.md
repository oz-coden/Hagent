# @hagent/turns

モデルと Tool を呼ぶ Run を、待機をまたぐ論理タスクとして管理します。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/turns
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { turn } from '@hagent/turns'; console.log(typeof turn)"
```

## 使用例

次の例では、`provider` にモデル接続用のアダプター、`model` にモデル ID、`tools` にホストが許可した Tool の配列を渡します。CI の状態を調べるには、対象サービスを照会できる Tool をホストが用意します。

```js
import { turn, advance } from "@hagent/turns";
const state = turn("CIを確認して", { maxResumes: 3, maxRequests: 20, maxCalls: 30 });
const result = await advance(state, { provider, model, tools });
```

provider、model、tools はホストが用意します。advance は単一の実行元から直列に呼びます。実行中は state.instructions に追加指示を入れられます。自律再開を有効にすると schedule_resume が利用できます。after はミリ秒、instruction は次の指示、data は任意の引き継ぎ情報です。deadline は Unix ミリ秒です。

`advance` は上限到達時に `result.limit` で停止理由を返します。期限切れは `deadline`、自律再開の回数超過は `resume` です。Core 0.1.3 以降ではモデル要求の `requests` と Tool 呼び出しの `calls` も区別できます。

waiting の場合だけ state を保存し、state.wake.at に次の advance を予約します。再開の際はホストが予約を一度だけ取得し、実行中の状態を記録してからモデルを呼びます。ユーザーによる即時再開では予約を取り消し、追加指示を入れてから advance を呼びます。state.wake.data は呼び出し前に取得します。予算は同一の state.id をキーに会計側で管理できます。未完了の messages は他の依頼へ流用しないでください。

scheduleTools(clock, operations, allow) は公開する予約操作を選択します。allow は同期で対象と新しい設定を検査します。公開する処理名、データ、頻度、件数、所有者はホスト側で制限してください。予約の一時停止解除は schedule_unpause です。

画像を送る場合は選択モデルを Turn に記録します。再開時に元の依頼と画像情報で vision を再評価し、許可されなくなった場合や選択結果が変わった場合は Provider への送信前に失敗します。新しい Turn では改めてモデルを選択します。

同じ Turn オブジェクトへの並行した advance は拒否されます。別プロセスや復元した別オブジェクトの排他はホストが行います。`committedHistory(state)` は正常完了した Turn から画像データを除いた履歴の独立したコピーを返します。

`scheduleTools` の直接実行では list と history は配列、get は Job、cancel、pause、resume は真偽値、create は予約 ID、update と run は処理結果を示す文字列を返します。

## 会話の圧縮と検索

`measureContext` はホスト提供の計測方法で使用量を見積もります。`compress` は完了済みの応答までを単位に古い履歴を要約し、使用量が減るときだけ要約と前後の見積もりを返します。keep は残す直近のターン数です。自動判定には入力枠 budget と開始率 start が必要で、target は要約を追加する前の残存履歴の目安です。要約によって最終使用率が目標を超える場合があります。

`contextView` で要約と未圧縮の履歴を組み合わせます。ホストは原文を別に保持し、今回追加されたメッセージだけを追記します。履歴の変更・権限の失効時には該当する要約を無効にしてください。要約方法、課金、アクセス制御はホストが決めます。

`conversationTools` は検索と原文の部分取得を提供します。read は呼び出しのたびに現在の利用者と Tool の権限を確認し、参照可能な会話の原文だけを返してください。発言 ID はその履歴内の位置です。

検索は大文字・小文字を区別しない Unicode のリテラル検索です。characters は Unicode コードポイント数で、絵文字のサロゲートペアを分割しません。start と offset は原文上の UTF-16 インデックスです。次の断片は `start + text.length` から取得します。ペアの途中を指す offset は拒否します。
