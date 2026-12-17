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
- history は初期5件、返信5段、追加取得は1回30件、追加分の累計60件・36,000 UTF-16コード単位が既定です。false で無効化します。temporary または no-context では履歴を取得せず、temporaryTools に許可した Tool だけを提供します。ephemeral は応答の公開範囲です。公開した一時チャットは Discord 上に残ります。
- images コールバックから画像を渡せます。discordImages は現在の依頼の Discord 添付を取得する補助関数です。画像の送信可否はホストが決めます。
- commands の独自処理は Agent の待機列を経由しません。権限は独自処理でも必ず検査してください。toolCommand のポリシーには Core の InvokeToolOptions（authorize、control、onMeasure、signal）を指定できます。toolCommand は引数変換・Core の検証・ホストの認可・結果整形を経てモデルを呼ばず実行できます。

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

## 任意の記憶の接続

`createDiscordInterface` の `memory(ctx)` はモデルへの送信ごとに呼ばれるホストの同期関数です。省略時は記憶を取得・保存しません。一時チャットと、Profile で記憶が無効な要求では呼びません。Discord の履歴設定とは独立しています。

```js
import { createDiscordInterface } from "@hagent/interface-discord";
import { memoryContext } from "@hagent/memory";

export function attach(client, agent, policy) {
  return createDiscordInterface({
    client,
    agent,
    memory(ctx) {
      const access = policy.forRequest(ctx);
      if (!access) return;
      return memoryContext(access.view, access.options);
    },
  });
}
```

ホストは依頼者、連携アカウント、所属、応答の公開範囲を確認し、送信先に開示可能な情報だけを選んでください。保存先、同意の管理、件数制限、検索方法、抽出モデルはホストが決めます。管理コマンドの追加や専用 DB の作成は行いません。

独自実装では `{ items, afterReply }` の片方だけでも返せます。items は指示と区別してモデルに渡す文字列の配列です。正常な回答の送信後に `afterReply(answer, signal, current, model)` を呼びます。非同期処理後の保存前には中止状態、`await current()`、アプリ固有の権限を再確認してください。処理中は実行枠を使用します。記憶処理の例外は onError に渡します。

画像や履歴の取得後に設定を読み直し、記憶参照の有無にかかわらず各モデル要求と Tool 実行の前に認可を確認します。チャンネル履歴を取り込んだ場合は閲覧権限を再確認し、失効した履歴を含む後続要求を止めます。allow と profile は同じ依頼中に複数回呼ばれるため、利用枠の消費や登録処理を含めずに実装してください。記憶を使う場合は Profile の本人 ID を維持してください。モデル送信用の本文は応答の公開範囲を考慮して選びます。

## ホストが実行と応答を管理する場合

`createDiscordRouter({client, allow, message, command, autocomplete, onError})` はメッセージ、チャット入力コマンド、入力候補のイベントを振り分けます。必要なハンドラーだけを渡します。同期関数 allow が true を返したイベントだけが対象です。Bot自身や他のBotのメッセージを除外します。DMの許可、利用者の権限、応答期限、実行と取消、終了時の処理はホストが管理します。close() は受付だけを終了します。同じイベントを createDiscordInterface と二重に購読しないでください。

message では権限確認後に `await discordAddress(message, client.user.id, {raw:true})` でメンションや返信を調べられます。via は mention、raw_mention、reply、または undefined です。raw は既定で無効です。明示的な別チャンネルの返信先は取得しません。参照の取得を行わない場合は replies を false にします。文字列だけの検査には hasDiscordMention(content, botId) を使います。

## ホストでの受付と通知

`discordIntake(onError)` の戻り値にチャンネルID、受付関数、発言IDを渡すとチャンネルごとに受付を直列化します。長時間の処理は受付関数からキューへ渡してください。`discordImageFilter` は許可する HTTPS オリジン、MIME 型、バイト数で添付候補を絞ります。取得時の検証は別途必要です。`discordNotification(id, content, users)` は送信先ごとに一意な発生IDから再送時に安定した nonce を作り、列挙した利用者だけにメンションを制限します。
