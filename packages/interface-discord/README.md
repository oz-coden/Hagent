# @hagent/interface-discord

discord.js の Client にメンション、返信、/ask、/cancel のハンドラーを接続します。ログイン、Intent、コマンド登録、Bot の終了はホストが管理します。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/interface-discord discord.js
```

天気コマンドの例も試す場合は、追加で `npm install @hagent/tool-weather` を実行してください。

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { createDiscordInterface } from '@hagent/interface-discord'; console.log(typeof createDiscordInterface)"
```

## 使用例

接続例の `client` は discord.js の Client、`allowedChannel` は許可したチャンネル ID です。`provider` と `model` は接続するモデルのアダプターと ID、`tools` は公開する Tool の配列です。Tool が不要なら空配列にします。

```js
import { createDiscordInterface } from "@hagent/interface-discord";
const bot = createDiscordInterface({
  client,
  allow: ctx => ctx.channelId === allowedChannel,
  agent: ctx => ({ model, provider, tools: ctx.temporary ? [] : tools }),
  globalLimit: 4, maxConcurrent: 1, maxQueue: 10,
  response: { progress: true, stream: true, summary: false },
  onError: console.error,
});
```

[接続例](https://github.com/oz-coden/Hagent/blob/main/examples/discord.mjs) はコマンド定義と専用の予約ストアを含みます。自動でサーバーの設定を変更しません。接続解除は await bot.close() です。

- 既定は同一チャンネルで直列です。key でグループ化を変更できます。DM は dm で有効化します。取消の対象 ID は依頼の Message または Interaction の ID です。指定がなければ同じチャンネルで操作できる最古の依頼が対象です。
- 応答は受け付け直後に送り、同じ返信を編集します。Interaction の有効期間に収まるよう待機時間・実行時間を制限してください。長文は分割し、メンション通知を抑制します。
- history は初期5件、返信5段、追加30件ずつ、累計60件・36,000文字が既定です。false で無効化します。temporary または no-context では履歴を取得せず、temporaryTools に許可した Tool だけを提供します。ephemeral は応答の公開範囲です。公開した一時チャットは Discord 上に残ります。
- images コールバックから画像を渡せます。discordImages は現在の依頼の Discord 添付を取得する補助関数です。画像の送信可否はホストが決めます。
- commands の独自処理は Agent の待機列を経由しません。権限は独自処理でも必ず検査してください。toolCommand は引数変換・Core の検証・ホストの認可・結果整形を経てモデルを呼ばず実行できます。

返信元の照会中も同じキーの受付順を保持します。照会自体は Bot 全体の実行枠を消費しません。Bot 宛てでない返信、照会失敗、照会中の取消の場合は順番を解放します。

## 構造化された Tool の直接実行

次の例は WeatherAPI のキー `apiKey` と、必須の文字列オプション `city` を持つコマンドを使います。文字列以外を返す Tool には第4引数で表示用の変換関数を渡します。引数と結果の型は Tool から推論されます。コマンドの登録、権限、表示はホストが管理します。

```ts
import { toolCommand } from "@hagent/interface-discord";
import { weather, weatherApi } from "@hagent/tool-weather";

const command = toolCommand(
  weather(weatherApi({ apiKey })),
  interaction => ({ location: interaction.options.getString("city", true) }),
  interaction => ({ authorize: () => interaction.channelId === allowedChannel }),
  result => result.location + " " + result.temperature + " °C",
);
```

`toolCommand` は受付後に最初の返信を編集し、2,000 文字を超える分を順番に追加送信します。全ての返信でメンション通知を抑止します。引数変換、認可、実行、整形に失敗すると定型文で応答し、元の例外をホストに返します。イベント経由では `onError` で記録できます。エラーの返信にも失敗した場合は両方の例外を AggregateError に格納します。送信済みか不明な返信は自動再送しません。

## アカウントと管理コマンド

managementCommands(options) は指定した機能に対応する definitions と commands を返します。definitions は Discord への登録用データです。登録と公開範囲はホストが管理します。commands は createDiscordInterface に渡します。個人情報を含む管理応答は追送分も本人だけに表示します。

- links は /account link の確認コードを Discord 本人の ID で照合します。
- instructions は /instruction の add、list、edit、enable、disable、delete、manage に対応します。manage は ID 付きの一覧と編集方法を表示します。personal は共通個人指示、discord は Discord 固有の個人指示、server、channel、thread は各領域です。discordScopes(source) は所属 ID の生成だけを行います。操作ごとにホストで権限を確認し、許可したビューだけを返してください。
- profile は /model と /preset の manage、select、reset に対応します。モデルは解除まで維持し、プリセットは個人の既定値を変更します。
- usage と memory は /usage と /memory manage の表示内容をホストで用意するための関数です。

エージェントにも設定を適用するには createDiscordInterface の profile に、要求元に対応する Profile を返す関数を指定します。設定時に Profile が得られなければ実行しません。ctx.userId は Discord ID のままで、ctx.accountId が内部 ID です。管理コマンドには agent 用の allow は適用されません。それぞれのコールバックで権限を確認してください。個人の指示や記憶を共有する場合は公開返信に含める情報も制限してください。

## 本人の発言からの自動記憶

任意の `discordExcerpts` はサーバー内で Bot が応答した本人の発言を抜粋し、同じ人が同じサーバーの同じチャンネルで質問した場合だけ参照します。Discord ID を使い、Web や他の Bot の個人記憶と混在させません。Bot ごとに専用の単一書き込みストアを用意します。

```js
import { createDiscordInterface, discordExcerpts, managementCommands } from "@hagent/interface-discord";

export function attach({ client, db, agent, allow, select }) {
  const excerpts = discordExcerpts({ store: db.table("discord-excerpts"), allow, select });
  const { definitions, commands } = managementCommands({ excerpts });
  const bot = createDiscordInterface({ client, agent, commands, excerpts });
  return { bot, definitions };
}
```

ホストが definitions を登録します。既存の管理コマンドを使う場合は同じ managementCommands 呼び出しに excerpts を追加します。本人限定の `/memory optin` で全サーバーについて有効化し、`optout` で保存と参照を停止します。既定は無効です。`status` は設定と総件数、`forgetme confirm:true` は本人の自動記憶全件と同意設定の削除です。通常の履歴、別ストアの記憶、送信済みの回答は残ります。

- `allow(ctx, operation, messageId, quote)` は同期で true を返した場合だけ許可します。公開範囲、現在の権限、元発言の削除・編集をホスト側で確認し、不明な場合は拒否してください。save は抽出前（quote なし）と保存直前、read は参照候補ごとに呼ばれます。元発言の変更イベントで `excerpts.remove(authorId, messageId)` を呼ぶと抜粋を削除できます。変更イベントの購読はホストが行います。
- `select(text, signal)` は回答送信後に現在の依頼本文から連続する抜粋を一つ返します。保存を見送る場合は undefined を返します。最大240 UTF-16コード単位、本人あたり新しい100件までです。重複や抽出中に同意・保存状態が変わった結果は破棄します。抽出中は実行枠を使うので時間と費用を制限してください。
- [モデルによる抜粋例](../../examples/discord-excerpts.mjs) は入力を抽出用 Provider に追加送信します。モデルの選別だけで秘密や他人の発言を除外できる保証はありません。送信前の判定、保存内容の検査、利用枠はホストで設定してください。
- 参照時は2文字以上の共通語の数で最大3件を選び、信頼されない引用としてモデルに渡します。DM・一時利用・本人限定応答・個人設定で記憶が無効な場合はこの機能を使いません。公開応答の /ask は参照のみです。通常の Discord 履歴取得は独立した設定です。
