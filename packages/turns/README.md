# @hargeness/turns

モデルと Tool を呼ぶ Run を、待機をまたぐ論理タスクとして管理します。

```js
import { turn, advance } from "@hargeness/turns";
const state = turn("CIを確認して", { maxResumes: 3, maxRequests: 20, maxCalls: 30 });
const result = await advance(state, { provider, model, tools });
```

provider、model、tools はホストが用意します。advance は単一の実行元から直列に呼びます。実行中は state.instructions に追加指示を入れられます。自律再開を有効にすると schedule_resume が利用できます。after はミリ秒、instruction は次の指示、data は任意の引き継ぎ情報です。deadline は Unix ミリ秒です。

waiting の場合だけ state を保存し、state.wake.at に次の advance を予約します。再開の際はホストが予約を一度だけ取得し、実行中の状態を記録してからモデルを呼びます。ユーザーによる即時再開では予約を取り消し、追加指示を入れてから advance を呼びます。state.wake.data は呼び出し前に取得します。予算は同一の state.id をキーに会計側で管理できます。未完了の messages は他の依頼へ流用しないでください。

scheduleTools(clock, operations, allow) は公開する予約操作を選択します。allow は同期で対象と新しい設定を検査します。公開する処理名、データ、頻度、件数、所有者はホスト側で制限してください。予約の一時停止解除は schedule_unpause です。

画像を送る場合は選択モデルを Turn に記録します。再開時に元の依頼と画像情報で vision を再評価し、許可されなくなった場合や選択結果が変わった場合は Provider への送信前に失敗します。新しい Turn では改めてモデルを選択します。
