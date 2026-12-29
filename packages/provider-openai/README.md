# @hagent/provider-openai

Responses API と Chat Completions に対応する Provider です。下の例は外部へ依頼を送信し、料金が発生する場合があります。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/provider-openai @hagent/core
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { openaiResponses } from '@hagent/provider-openai'; console.log(typeof openaiResponses)"
```

## 使用例

環境変数 `OPENAI_API_KEY` に API キー、`MODEL` に利用可能なモデル ID を指定します。

```js
import { run } from "@hagent/core";
import { openaiResponses } from "@hagent/provider-openai";

const apiKey = process.env.OPENAI_API_KEY;
const provider = openaiResponses({ apiKey });
const result = await run("こんにちは", { provider, model: process.env.MODEL, maxTurns: 1 });
console.log(result.status, result.text);
```

同じパッケージの `openai({ apiKey })` で Chat Completions を選べます。どちらにも独自の `fetch` を渡せます。

Responses は `store: false` で動作します。会話を続けるときは、暗号化された推論項目などを含む `result.messages` をそのまま `history` に渡します。

[ソースからのビルド手順と組み合わせ例](https://github.com/oz-coden/Hagent#readme)

## 生成設定

[共通設定](https://github.com/oz-coden/Hagent/tree/main/packages/provider-http#provider-の設定)の headers、endpoint、temperature、maxOutputTokens、parameters を利用できます。maxOutputTokens は Chat Completions では max_completion_tokens、Responses では max_output_tokens です。Responses の store は false に固定されています。推論設定は対応するモデルで指定してください。

以下は独立した設定例です。`apiKey` には環境変数 `OPENAI_API_KEY` の値を渡します。

```js
import { openai, openaiResponses } from "@hagent/provider-openai";

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("Missing OPENAI_API_KEY");
const chat = openai({ apiKey, parameters: { reasoning_effort: "low" } });
const responses = openaiResponses({
  apiKey, maxOutputTokens: 2048,
  parameters: { reasoning: { effort: "low" } }
});
```

## Batch API でまとめて処理する

`@hagent/provider-openai` 0.1.3 以降の `openaiBatch` は、独立したテキストの依頼を OpenAI の `/v1/responses` にまとめて送ります。通常の `run` とは別に使います。画像、ツール実行、会話の継続、ストリーミングには対応していません。

### 送信前に確認する

`openaiBatchFile` はローカルで入力を検証し JSONL の File を返します。依頼ごとに一意で、個人情報を含まない `customId` を割り当ててください。1 ファイルは同じモデルで 1～50,000 件、UTF-8 で最大 200,000,000 バイトです。ファイルの作成には入力全体をメモリに保持するため、メモリが限られる場合は小さな単位に分割してください。

```js
import { openaiBatchFile, openaiBatch } from "@hagent/provider-openai";

const input = {
  model: process.env.MODEL,
  instructions: "問い合わせを「配送」「返品」「その他」のいずれかに分類してください。",
  maxOutputTokens: 128,
  requests: [
    { customId: "q-1", input: "何日くらいで届きますか？" },
    { customId: "q-2", input: "サイズ交換はできますか？" },
  ],
};
console.log(openaiBatchFile(input).size);
```

### アップロードと開始

以下では外部に入力を送信し、生成料金が発生します。`MODEL` には Batch と Responses に対応するモデルを指定してください。ホスト側で事前に予算、送信可否、機密情報を確認します。通常の Provider に適用したモデレーションや利用上限はこの API に引き継がれません。

```js
// 上の例に続けて実行
const batch = openaiBatch({ apiKey: process.env.OPENAI_API_KEY });
const fileId = await batch.upload(input);
console.log("Input file", fileId);
const job = await batch.create(fileId);
console.log("Batch", job.id);
```

実運用ではファイル ID、ジョブ ID、元の依頼と `customId` の対応を永続化します。自動再試行や常駐ポーリングは行いません。開始要求の応答が失われた場合は、再送前に OpenAI 側で同じファイルのジョブが作成済みか確認してください。

### 後から結果を取得する

別プロセスでも保存したジョブ ID から再開できます。次の例は状態を一度確認し、処理が終了していれば結果を読み取ります。

```js
import { openaiBatch } from "@hagent/provider-openai";

const batch = openaiBatch({ apiKey: process.env.OPENAI_API_KEY });
const job = await batch.retrieve(process.env.BATCH_ID);
console.log(job.status, job.counts, job.errors);
if (["completed", "expired", "cancelled"].includes(job.status)) {
  for await (const item of batch.results(job.id)) {
    // 本文は item.ok が真のときだけ item.text で参照できます。
    console.log(item.customId, item.ok ? "OK" : item.code, item.usage?.totalTokens);
  }
}
```

- 結果は入力順とは限りません。`results` は最新状態を確認し、出力とエラーの両ファイルを順に読みます。行ごとの失敗、拒否、未完了には `ok: false` を返します。ジョブ全体の検証失敗は `retrieve` の `errors` で行番号とコードを確認します。
- 行の破損、重複 ID、完了時の件数不一致などは途中で例外になります。1 行の上限は UTF-16 で 16,777,216 コード単位です。保存にはジョブ ID と `customId` の組を使用し、最後に元の依頼一覧と照合してください。
- `batch.cancel(job.id)` は取消を要求します。`cancelling` 中は再度状態を確認します。取消や 24 時間の処理期限切れでも実行済みの分には課金され、部分結果を取得できる場合があります。
- 各メソッドの第 2 引数には AbortSignal を渡せます。省略時のタイムアウトは 1 操作につき 120 秒です。通信の中断ではサーバーのジョブは停止しません。
- `store: false` を指定しても Batch 用の入出力ファイルは別途保存されます。出力とエラーファイルの既定の保持期間は作成から 30 日です。必要な結果は早めに回収してください。

[OpenAI Batch API ガイド](https://developers.openai.com/api/docs/guides/batch) · [API リファレンス](https://developers.openai.com/api/reference/resources/batches/methods/create/)

### 一覧から開始結果を復旧する（0.1.4 以降）

`list` は 1 ページだけ取得し、Responses 用のジョブを返します。`limit` は絞り込み前の件数です（1～100、既定 20）。別用途のジョブしかないページでも `nextAfter` があれば次のページがあります。

```js
import { openaiBatch } from "@hagent/provider-openai";

const batch = openaiBatch({ apiKey: process.env.OPENAI_API_KEY });
const first = await batch.list({ limit: 10 });
for (const job of first.jobs) console.log(job.id, job.status);
if (first.nextAfter) {
  const second = await batch.list({ after: first.nextAfter, limit: 10 });
  console.log(second.jobs.length);
}
```

ジョブごとに新しい入力ファイルを用意し、`create` の前にファイル ID を保存してください。開始の応答が届かなければ、別プロセスから次のように照合できます。アップロード自体の応答を失いファイル ID が不明な場合は利用できません。

```js
import { openaiBatch } from "@hagent/provider-openai";

const batch = openaiBatch({ apiKey: process.env.OPENAI_API_KEY });
const result = await batch.recover(process.env.INPUT_FILE_ID);
if (result.status === "found") {
  console.log(result.job.id, result.job.status);
} else if (result.status === "ambiguous") {
  console.log(result.ids); // 同一ファイルの複数のジョブを個別に確認
} else {
  console.log("未確認。時間を置いて再照合してください。");
}
```

`recover` は全ページを読み取ります。結果は照合時点のものです。反映の遅延や同時実行があるため、未検出は未作成の証明にはなりません。途中の通信失敗やタイムアウトでは例外を返します。いずれも自動で再送・取消はしません。

取消時は保存済みの組を `batch.cancel({ id: batchId, inputFileId: fileId })` に渡すと、対象のエンドポイントとジョブ ID に加えてファイル ID も照合します。既存の `batch.cancel(batchId)` ではファイル ID の一致は確認できません。どちらも直前に状態を取得し、`validating` または `in_progress` の場合のみ取消を要求します。他の状態では取得したジョブをそのまま返します。確認と取消の間に状態が変わる可能性があります。ホスト側で利用者ごとの操作権限を必ず確認してください。

[一覧 API](https://developers.openai.com/api/reference/resources/batches/methods/list/) · [取消 API](https://developers.openai.com/api/reference/resources/batches/methods/cancel/)

### Moderation との併用

[実行例](https://github.com/oz-coden/Hagent/blob/main/examples/moderated-batch.mjs) では、固定の問い合わせを 1 件ずつ検査し、全件が通ったときだけファイルをアップロードします。取得した回答も個別に検査し、許可した本文だけを呼び出し元に渡します。検査に失敗したら処理を中断します。外部に送信できない情報は、最初の検査より前にホストで除去してください。

ソースのルートでビルド後、`OPENAI_API_KEY` と `MODEL` を設定して、各手順を別々に実行します。入力と回答が OpenAI に送信され、生成には料金が発生します。

1. `node examples/moderated-batch.mjs upload` でファイル ID を保存します。
2. `node examples/moderated-batch.mjs create FILE_ID` を一度実行し、ジョブ ID を保存します。結果が不明なら `node examples/moderated-batch.mjs recover FILE_ID` で照合します。
3. 終了後に `node examples/moderated-batch.mjs read FILE_ID BATCH_ID` を実行します。端末には本文を出力せず、依頼 ID と判定だけを表示します。
