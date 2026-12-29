# @hagent/moderation

テキスト会話の入力を生成前に、回答を利用者に渡す前に検査します。分類器はホストが指定します。パッケージの読み込みや既存 Provider の利用だけで検査先に通信することはありません。

## OpenAI で生成と検査を行う

次の例は外部に本文を送信し、生成料金が発生します。モデル、送信先、履歴の扱いを決めてから実行してください。

```js
import { run } from "@hagent/core";
import { moderateText, openaiModeration, ModerationError } from "@hagent/moderation";
import { openai } from "@hagent/provider-openai";

const apiKey = process.env.OPENAI_API_KEY;
const classify = openaiModeration({ apiKey, timeoutMs: 10_000 });
const provider = moderateText(openai({ apiKey }), { classify });
const result = await run("春の季語を三つ教えて", {
  model: process.env.MODEL,
  provider,
});
if (result.status === "completed") console.log(result.text);
else if (result.error instanceof ModerationError) {
  console.error(result.error.stage, result.error.reason, result.error.status);
}
```

`openaiModeration` は [Moderations API](https://developers.openai.com/api/docs/guides/moderation) の `omni-moderation-latest` にテキストを送ります。送信先は OpenAI 固定です。リダイレクト、再試行、別サービスへの自動転送は行いません。テストには `fetch` を注入できます。既定のタイムアウトは検査ごとに 10 秒です。

単独でも `await classify(text, { stage: "input", signal })` で分類できます。返り値は `{ flagged, categories, scores }` です。分類のみでは拒否や利用停止は行いません。

## OpenRouter など別の Provider を使用する

```js
import { openrouter } from "@hagent/provider-openrouter";
import { moderateText } from "@hagent/moderation";

export function chat(apiKey, classify, decide) {
  const provider = openrouter({
    apiKey,
    provider: { zdr: true, allow_fallbacks: false, data_collection: "deny" },
  });
  return moderateText(provider, { classify, decide });
}
```

`classify(text, { stage, signal })` はホストが選んだ非同期の分類器です。生成先の設定や API キーは分類器には渡りません。ここに `openaiModeration` を渡すと、OpenRouter と別に OpenAI にも入力と回答が送信されます。生成先のデータ保持設定は検査先に適用されません。各提供元の利用条件と利用者への説明・同意を確認してください。

## 判定とエラー

- `stage` は `input` または `output` です。既定では `flagged` が真なら拒否します。フラグは違反の確定を意味しません。ホストは `decide(result, { stage, signal })` で相談や引用などの扱いを決められます。同期・非同期のどちらにも対応します。
- `allow` の場合だけ続行します。`block` と `review` はどちらも処理を止めます。審査依頼の作成、記録、通知はホストが明示的に行います。
- 分類器や判定処理の失敗は `unavailable`、対象外の入出力は `unsupported` です。`ModerationError` は本文を含まず、HTTP エラー時は `status` にステータスコードが入ります。取消は Core の `cancelled` になります。生成先自体の例外は独自に扱ってください。
- 拒否や検査失敗を理由に未検査の Provider で再実行しないでください。出力の検査失敗でも生成料金は発生し得ます。会計には生成 Provider を先にラップし、その外側に `moderateText` を置くと実際の生成要求を計測できます。

## 検査の範囲

- 既定の `history: "all"` はユーザーとアシスタントの本文を改行でつないで一度に検査します。長さの制限はホストで設定してください。`"trusted"` は最後のアシスタント発言より後のユーザー入力だけを検査します。同じ規則で承認済みの改変できない履歴に限定してください。分割された依頼の文脈を見落とす可能性があります。
- システム指示は信頼できるホストが設定します。分類器には送信しません。画像、Tool 定義、Tool 呼び出しとその履歴は受け付けません。Provider 独自のメタデータは引き継がないため、その情報が必須の会話には使用できません。
- ストリームの本文、推論差分、使用量の raw データを転送しません。Core は検査を通過した最終回答だけを一度通知します。トークン数は出力判定にかかわらず通知します。
- この処理の境界は Provider です。Core の実行記録や Web の受付時点で入力が保存される場合があります。機密情報の検出や保存前の拒否が必要なら、受付時に別途検査してください。外部検査前の機密情報除去はホストの責務です。
