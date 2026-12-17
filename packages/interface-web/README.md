# @hagent/interface-web

Node.js ホストが提供するエージェントを、ブラウザから操作します。既定の単独利用に加え、認証を設定して利用者ごとに会話を分離できます。ホストが会話ごとの履歴・タスクと実行中の AbortController を所有します。永続化、会計、Shell は任意です。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/interface-web
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { serveWeb } from '@hagent/interface-web'; console.log(typeof serveWeb)"
```

## 使用例

```js
import { serveWeb } from "@hagent/interface-web";

const host = await serveWeb({
  agent({ publish }) {
    return {
      model: "offline",
      provider: {
        capabilities: { streaming: true, tools: false },
        async generate({ onText, messages }) {
          const text = messages.at(-1).text;
          onText(text);
          publish("message.txt", text);
          return { text };
        },
      },
    };
  },
  onError: console.error,
});
console.log(host.url); // 私用の端末でのみ表示
process.once("SIGINT", () => host.close());
```

- 認証を設定しない場合、`serveWeb({agent, port?, store?, onError?})` は 127.0.0.1 で待ち受けます。既定は空きポートです。**起動リンクを知る人は全会話・成果物・設定された Tool を利用できます。** URL のフラグメントにある鍵をタブ内に保持し、API の Authorization ヘッダーに使用します。リンクの共有やログへの保存、外部公開は避けてください。VM 内なら同じ番号のローカルポートを SSH で転送し、発行された URL をそのまま開きます。
- `agent({conversationId, taskId, prompt, signal, publish})` はタスク開始時に同期で Core の実行設定を返します。履歴は自動で渡されます。設定の signal があればブラウザからの取消と合成します。設定の onEvent は同期観測用です。例外の詳細はホストの onError に渡します。観測関数からは例外を投げないでください。
- 画面から実行中に送ったテキストは同一タスクへの追加指示です。画像付きの依頼や API で follow を指定しない依頼は新しいタスクになります。同じ会話は順番に実行し、追加指示は正常完了した Run の履歴だけを引き継ぎます。取消・失敗・上限到達したタスクは依頼、観測済みの Tool 結果、成果物とともに画面に残ります。復元時も最終回答のない依頼はモデルに渡しません。別の会話は並行して進みます。取消は指定タスクだけに適用します。待機中の別の依頼は個別に取り消してください。既に発生した副作用は残り得ます。
- 本文は差分で表示し、完了時に最終回答を反映します。Tool 名・結果も表示します。履歴の Provider 固有情報や使用量は画面に送信しません。モデル出力や Tool 結果自体に含まれる秘密は除去しません。
- 実行中のホストコードから `publish("report.txt", text)` または `publish(name, uint8Array)` を呼ぶと、その時点の内容をコピーします。ファイル名にパスは指定できません。ブラウザは成果物 ID で内容を取得します。プレビューは UTF-8 テキスト用です。取得物を実行する前に内容を確認してください。
- タブを閉じても処理は続きます。同じリンクから会話を選び直せます。通信断時には表示用の状態を再取得します。送信に対する返答が途切れた場合は、会話を確認してから再送してください。
- `store` に `Map<string, Conversation>` または SQLite の `db.table<Conversation>("conversations")` を指定できます。受付・状態変更・モデル要求開始・Tool 開始/終了・成果物追加・終了時に会話を保存します。途中のストリームは直近の保存以降失われ得ます。再起動時に実行中・取消中・待機中のタスクは中断として扱い、再実行しません。新しいリンクを使用してください。
- 実行中にモデル要求や Tool の進捗の保存で例外が起きると、その Run は失敗します。失敗状態を最後に保存できれば、次の待機タスクに進みます。実行開始または終了状態を保存できない場合は、ホスト全体で新規受付と待機タスクの開始を止めます。別の会話で既に動いている Run は継続します。保存先を復旧し、再起動前後に実際の作業結果を確認してください。
- 終了時は `await host.close()` で受付を停止し、実行中の処理に取消を通知して終了を待ってから DB を閉じます。Provider と Tool は signal に応答する必要があります。

一時チャットは会話ストアに書き込まず、同じホストの稼働中は再接続できます。終了ボタンで破棄します。ホストの agent には temporary が渡ります。システム指示への記憶注入もホスト側で停止してください。許可する Tool 名を temporaryTools に指定します。既定は空です。外部サービスの保存や Tool による副作用は別途管理してください。

turnLimits から maxResumes、maxRequests、maxCalls、deadline を返すと論理タスク単位の上限を指定できます。自律再開の既定は0回です。再開待ちだけが復旧対象で、再開時に agent が受け取る resumeData は予約の追加データです。

一時チャットでも turnLimits の maxRequests、maxCalls、deadline を適用します。自律再開は無効です。

## ログインと複数利用者

Identity を使う場合は次のように接続します。accounts は初期設定済みの identity インスタンスです。agent は認証済み userId を受け取ります。

```js
const host = await serveWeb({
  auth: { ...accounts, canUse: id => accounts.allowed(id, "web.use") },
  store: db.table("conversations"),
  agent: ({ userId }) => createAgentFor(userId),
  port: 8787,
});
```

- Owner 以外の一般利用者には web.use を許可するロールを割り当てます。自己登録はありません。モデル、Tool、記憶、利用枠、Shell の分離は createAgentFor で行います。Web の管理権限があっても他人の会話を取得する経路はありません。
- auth は login、session、logout、canUse と任意の exchange、onDisabled を受け取ります。追加認証欄の値は login の第 3 引数です。認証試行はサーバー全体で毎分20回、同時2回までです。セッション用 Bearer はタブの sessionStorage に保存します。同じオリジンに別のアプリを置かないでください。ログアウトは当該セッションを終了します。別タブやオフライン端末で既に表示した情報の回収はできません。
- Identity の onDisabled を接続すると無効化・削除時に予約と待機を取り消し、実行中の処理に中止を要求します。既に発生した副作用は残ります。保存データの削除はホストが別途行います。canUse は再開時にも検査されるため、無効・削除済みの ID には false を返してください。
- 所有者のない旧形式の保存先は legacyOwnerId を明示した場合のみ、その ID に割り当てて書き戻します。バックアップ後、旧利用者の ID を指定して一度起動してください。所有者付きの会話を認証なしで開くことはできません。
- ローカル接続では、ホスト管理者が `host.url + "#link=" + accounts.localLink()` を生成できます。5分以内に一度だけログインできる秘密です。SSH で同一ポートを転送し、ログに残さず利用してください。
- ドメインで利用する場合は `publicOrigin: "https://chat.example.com"` のように末尾のスラッシュなしで指定します。待受は 127.0.0.1 のままです。専用の HTTPS リバースプロキシで公開 Host・Origin・Authorization を維持し、HTTP の平文アクセスを禁止し、応答のキャッシュ・ストリームのバッファリングを無効にしてください。POST には正しい Origin が必要です。公開用サーバーはローカルリンクを交換できません。認証なしのサーバーをプロキシで公開しないでください。

## 管理画面

`serveWeb` の auth に `webAdmin` の戻り値を渡すと、チャットのサイドバーから管理画面を開けます。管理機能は明示的に接続した場合だけ有効です。

```js
import { serveWeb, webAdmin } from "@hagent/interface-web";

const auth = webAdmin(accounts, {
  canUse: id => accounts.allowed(id, "web.use"),
  ledger, // accounting() または compactAccounting() の戻り値
  costUnit: "円", // ホストが記録する原価の単位
  permissions: ["memory.read", "memory.create"],
});
const host = await serveWeb({ auth, agent });
```

初期 Owner は全項目を操作できます。一般利用者には web.use、管理画面を開く人にはさらに web.admin を許可します。管理画面では利用者名、所属ロール、有効状態を確認できます。次の権限は操作ごとにサーバーで再確認します。

| 権限 | 操作 |
| --- | --- |
| identity.users.create | 利用者を追加。初期所属は全員共通ロールのみ |
| identity.users.manage | 無効化・再有効化 |
| identity.users.reset | パスワードの再設定 |
| identity.users.delete | 無効化した利用者の削除。purge の接続が必要 |
| identity.roles.manage | ロールの作成・編集・削除と所属変更 |
| web.usage.read | ホスト全体、利用者別、選択したロールの累積利用量。ledger の接続が必要 |

利用枠の変更と管理者権限の付与には Owner または管理者権限が必要です。管理者でも自身と同順位以上の利用者・ロールを操作できません。Owner の移譲には現在のパスワードが必要で、全セッションが失効します。単独アカウントから移行する場合はログイン後に全員共通ロールを確認し、パスワードで確定します。

ホスト独自の権限名は permissions、利用枠名は allowances に列挙します。未登録の項目を含むロールは管理画面から変更できません。実際の Tool の公開や利用枠の適用はホストで行います。利用量は利用者 ID を渡した userLimits で記録し、原価の換算と確定はホストが行います。metrics に全体と user の両方の集計軸を持つ createMetrics の戻り値を渡すと Tool 実行回数も表示します。全体には削除済み利用者の消費も残り、ロール別では現在の所属者だけを数えます。

削除を提供する場合は削除可能な会話ストアと、記憶などホスト側の個人データを消す async purge(userId) を指定します。無効化後に名前を入力して削除を確定します。アカウント、会話、ホスト側データの順に消去します。ストアをまたぐ処理は一括でロールバックできません。失敗時は表示された ID で残存データを確認し、消去を完了してください。

## チャットグループとプリセット

`workspace` を指定すると、サイドバーからグループを作成し、個人の既定値、プリセット、カスタム指示を編集できます。新規チャットは開いているグループに入ります。既存の会話は「会話設定」で移動します。「モデル・実行設定」で維持を選ばない場合は次の新規タスクだけに適用され、実行中のタスクがある場合はキューに入ります。

```js
const host = await serveWeb({
  auth,
  store: db.table("conversations"),
  workspace: {
    store: db.table("workspace"),
    catalog(userId) {
      return {
        models: [{
          id: "example", name: "Example",
          fields: {
            effort: { name: "推論強度", type: "select",
              choices: ["low", "high"], default: "low" }
          }
        }],
        tools: ["weather"],
        presets: [{ id: "short", name: "要約", settings: { text: "短く要約してください。" } }],
      };
    },
  },
  agent({ userId, settings }) {
    return makeAgent(userId, settings.model, settings.values);
  },
});
```

- 上の makeAgent はホストで用意する関数です。catalog にはその利用者に提供できる公開情報だけを返します。先頭モデルが既定です。モデル ID は Provider に渡す実際の名前を指定します。認証なしの利用では userId は undefined です。設定の保存先を省くとホスト終了時に失われます。会話と設定は別テーブルに保存し、一緒にバックアップしてください。
- ホストの defaults、個人、親から子のグループ、会話、今回の順に解決します。各段階でプリセットを先に適用します。設定値はモデルを明示した階層で指定し、別モデルに変えるとリセットします。select、multiSelect、boolean、number、string の値を実行時に検査します。モデル固有の値はホストが Provider 用に変換してください。
- Tool は catalog と agent が共に提供する範囲に限ります。一時チャットでは temporaryTools でも制限します。個人の指示は順序と有効状態を持ち、プリセットなどで有効状態を上書きできます。利用者の追加指示は agent の system の後に連結します。アクセス制御はホストのコードで行ってください。
- 記憶と履歴検索は settings.memory、settings.history で利用意向を受け取ります。無効時は memory_ で始まる Tool と history_search をそれぞれ除外します。独自の検索や情報注入もホストで制限してください。settings.groups は親から子への ID 列、settings.scopes は利用者のグループと方向別の参照設定です。ホストは共通の親を付けて Scope に渡し、本人確認と権限による制約を重ねます。画面の設定だけで外部の保存先にはアクセスしません。
- グループ移動は次回から継承内容を変えます。既存の会話履歴と保存済みの記憶は書き換えません。使用中のグループ・プリセット・指示を削除するには、先に所属や参照を外してください。実行中や再開待ちの会話は終了後に移動できます。

## モデル選択の維持

「モデル・実行設定」でモデルを選び、必要に応じて推論強度などを指定します。「解除するまで維持（推論設定を含む）」を有効にすると、同じ利用者の既存・新規チャットでグループや会話の指定より優先します。追加指示、Tool、記憶などの選択は今回の依頼だけに適用します。維持中でも一回だけ別のモデルを指定できます。入力欄の上で「維持を解除」を押すと元の継承設定に戻ります。維持状態は workspace の保存先を使用します。サーバー側のモデル制限は常に適用します。

## 履歴の操作

タスクを終了してから、入力欄の上または完了した回答の「この回答から…」で操作します。

| 操作 | 次のモデル要求に含める履歴 |
| --- | --- |
| 履歴をクリア | 以前のやり取りをすべて除外 |
| ここまで巻き戻す | 選択した回答までの有効な履歴 |
| チャットを分岐 | その回答までの履歴をコピーした別会話 |
| サイドチャットを開く | その回答までの履歴をコピーした一時チャット |

クリアと巻き戻しでは元の記録を折りたたんで残します。除外した回答を残して別の展開を試すには先に分岐してください。グループ設定、長期記憶、利用実績、実行済みの外部操作は変わりません。分岐先にはファイルの実体をコピーしません。元の会話で取得してください。

サイドチャットと一時チャットからの分岐は永続化しません。元の会話には内容を自動転記しません。「元の会話へ」は表示の切り替えです。サイドチャットを破棄するときは「一時チャットを終了」を選びます。

## Discord との連携

認証付きの serveWeb に discord: { links, targets, open } を指定すると、サイドバーに「Discord 連携」が表示されます。links は任意です。自分の Discord ID を入力し、発行されたコードを Discord の /account link に渡します。コードは本人専用です。解除するとログアウトします。

targets(userId) は表示可能な対象の ID と名前を返します。open(userId, target, operation) は対象 ID を信用せず、要求ごとに所属、Discord 権限とホストの許可を検査し、許可した指示ビューだけを返してください。確認できないときは undefined を返します。アカウント連携だけではサーバーの情報は表示されません。

## 個人の記憶を管理する

`serveWeb` に `memory` を渡すと、サイドバーの「記憶を管理」から保存先を選び、項目の追加・検索・編集・無効化・再有効化・移動・削除ができます。以下は単独利用の例です。既存の Agent 設定を返す関数を渡してください。

```js
import { serveWeb } from "@hagent/interface-web";

export function start(agent, store = new Map()) {
  const targets = [{ id: "personal", name: "個人" }, { id: "work", name: "仕事" }];
  return serveWeb({
    agent,
    memory: {
      store,
      localOwnerId: "local",
      targets: () => targets,
      authorize: (id, q) => id === "local" && targets.some(t => t.id === q.to),
    },
  });
}
```

- 永続化には SQLite の `db.table("notes")` などを渡します。Agent と共有する場合は同じストア、ownerId、scope を使い、Agent 用の Tool と権限は別途指定します。管理画面を有効にしてもプロンプトに自動で記憶を追加することはありません。
- ログインを使う場合は localOwnerId を省略し、targets と authorize を利用者別に実装してください。所有者はログイン中の内部 ID に固定されます。targets は本人に表示してよい保存先だけを返します。authorize は操作ごとに現在の権限を同期判定し、明示的に true を返した場合に許可します。移動には元の read と delete、移動先への create が必要です。管理画面での q.from は選択中の保存先、q.to は操作対象です。チャットから保存する場合の q.from は以下の規則で決まります。
- 無効な記憶も管理画面で検索できます。本文の変更には再有効化が必要です。移動すると参照範囲が変わる場合があります。削除しても過去の回答や Tool 結果に転記された内容は残ります。

### チャットから記憶に保存する

通常チャットの完了した回答で「この回答から…」を開き、「質問を記憶に保存…」または「回答を記憶に保存…」を選びます。質問は最初の入力本文、回答は最後のモデル出力の本文だけが下書きになります。添付や Tool の実行結果は別途コピーされません。保存先を選び、必要な部分だけに編集して「記憶に保存」を押します。保存先には作成権限が必要です。

保存時に本人の会話と完了したタスクを再確認し、元の会話 ID を conversationId に記録します。本文は利用者が変更できるため、原文の証明には使えません。一時チャット、サイドチャット、履歴から除外した回答からは保存できません。保存済みの記憶は会話を巻き戻しても残ります。

「チャットから記憶に保存」では、サーバーで確認した現在のグループ ID（未所属なら会話 ID）を q.from、選択した保存先を q.to として create を判定します。ホストが別の Scope ID を使う場合は `memory.sourceScope(userId, { id, group })` で対応付けてください。対応がなければ例外を投げて拒否します。保存先内の作成権限と、別のグループからの作成権限は分けて設定してください。

### モデル送信時の参照と回答後の抽出

`serveWeb({ requestMemory, ... })` は管理画面用の memory とは独立したオプションです。同期関数に prompt、conversationId、taskId、signal と、設定済みの場合は userId、settings が渡ります。ホストは現在の利用者と所属から権限付きビューを用意し、`@hagent/memory` の memoryContext の結果、または undefined を返します。一時会話では呼びません。会話を保存した後に抽出を行うため、抽出中はその会話の後続タスクが待機します。

Workspace の catalog.extraction に候補を設定すると「記憶の自動抽出」で選択できます。個人の既定値で無効にすると、個別の会話設定より優先されます。手動の記憶管理には影響しません。

## Web コマンド

入力欄の先頭に `/` を入力すると候補を表示します。上下キーと Enter、またはタップで選択し、送信ボタンか Ctrl / Cmd + Enter で実行します。パスなどは「本文として送信」を選びます。コマンドをモデルへの追加指示として記録することはありません。

- `/help` は利用可能な操作を一覧にします。会話の状態に応じて `/search 語句`、`/branch`、`/rewind`、`/clear` が使えます。検索は現在の有効な履歴に限ります。Workspace 構成では `/model` から今回の設定を開けます。
- `/btw 質問` は親の完了済みの会話を引き継ぎ、サイドパネルで別の一時チャットを始めます。進行中の依頼文は引用し、生成途中の応答は含めません。追加質問と停止はサイド側だけに作用します。パネルを閉じても処理は続き、一覧から開き直せます。並列実行に必要な枠や費用の制限はホストで設定してください。
- `commands` に名前をキーとして `{description, allowed(userId), run({userId, conversationId, args})}` を登録できます。組み込み名を避けてください。結果はテキストとして表示します。Tool への公開は独立しています。
- `/schedule` は `schedules` を構成した場合に、指定日時、間隔、タイムゾーン付き cron の登録・変更・停止・再開・削除を提供します。`allowed(userId)` は許可した種別（`notify`、`agent`）に送信先と料金の説明を対応させます。`parse` は自然文の入力補助、`validate` は登録条件の制限に使えます。実行時にも所有者の権限を再検査します。`execute` は送信先、予算、副作用の管理を行い、signal を尊重してください。永続化する場合は再開タイマーと独立した専用の `store` を渡します。ホストの稼働が必要です。

## コンテキストと原文

`context` は利用者、会話、実効設定、一時チャットかどうかに応じて `@hagent/turns` の ContextPolicy を返す関数です。モデルや情報へのアクセス条件が変わったら revision を変更します。推定には副作用のない count と指示・Tool の見積もり overhead を使い、budget に出力予約を差し引いた入力枠を指定します。上限不明時は割合を出しません。draftBytesPerToken を設定すると、下書きをブラウザ内で概算します。添付や後から注入される記憶は自動計上されません。

`/context` または使用率リングで、次の入力の推定値と前回報告された入力トークン数を確認できます。`compact` を提供すると `/compact` から手動で要約・解除できます。auto が設定された会話では、自動圧縮を継承・有効・無効から選べます。自動判定は新規タスクの開始時に行い、実行途中の Tool や再開待ちの処理は分割しません。元の履歴は保持され、ストレージ使用量は減りません。

`search` で件数と抜粋長を指定すると、Tool 対応モデルは `search_conversation` と `get_messages` で現在の会話の原文を取得できます。Workspace を使う場合は履歴参照を有効にし、対象の Tool 名も許可してください。clear や rewind で除外した発言、他の会話、内部の Tool 出力は検索されません。

リポジトリの `npm run web` はローカルの抜粋デモです。`npm run web:dev -- --model MODEL --cwd PROJECT --input-budget TOKENS` は指定した入力枠とバイト数による概算を使います。実モデルで要約すると追加の API 料金が発生し、自動圧縮の初期値は無効です。この例では通知をホストの端末に表示します。開発用ホストは任意の Shell コマンドを実行できるため、専用環境で使い、起動リンクを共有しないでください。

## 統計・共有設定・横断検索

`examples/web-login.mjs` はログイン付きの構成例です。利用者ごとのデモポイントと、所属グループの境界を考慮した本人用の履歴検索を有効にしています。ホストが構成しなければこれらの操作は表示されません。

- `usage` に Accounting の usageReport で作った report と disclosure を渡すと、サイドバーと `/usage` から本人の利用量を確認できます。webAdmin の reports にも指定すると既存の統計権限の範囲で全体・ロール・利用者別に表示します。disclosure は actor と self または admin から公開項目と集計軸を決めます。undefined は非公開です。認証なしのホストでは localOwnerId を指定します。
- `sharing` は結果上限 limit、抜粋長 characters、参照元ごとの context と任意の設定ストア store を受け取ります。認証なしでは localOwnerId が必要です。`webHistory(groups)` は Web 内の手動検索を提供します。第 2 引数 true で Agent 検索を選択可能にします。Workspace 利用時は履歴の利用と history_search Tool も許可してください。
- `/sharing` は現在の会話または新規会話のグループから見た共有設定です。`/find 検索語` は横断検索、`/search 検索語` は現在の会話の検索です。日付と参照先で絞り込み、Web の結果を開くと元の発言に移動します。一時チャット、除外済みの発言、途中の応答、Tool 出力は検索に含めません。
- 他の Interface の記録は、確認済みの連携に基づきホストが context に Scope と規則を追加し、read から参照可能な本人の SharedItem を返します。個人記憶には linkedMemories を利用できます。元の本人 ID、個人 Scope、連携時刻と世代をホスト側で確認して渡してください。連携前の記録を含む参照先は prelink を有効にして、各記録の earlier を明示します。サーバー共有データを個人記憶として渡さないでください。
- モデル用検索は history_search、shared_memory_search、shared_instructions_search、shared_preset_search を使用します。結果と自動参照した情報は未信頼の引用として要求時にのみ追加します。個人指示やプリセットの参照で実行権限やモデル設定は変わりません。解除後の新規参照は止まりますが、既に回答に含まれた文面は残ります。

### 保守中の受付制御

`serveWeb()` の返り値で `pauseIfIdle()` を呼ぶと、処理中の POST、実行中・待機中のタスク、一時チャットの処理、圧縮処理がなく、受付中の場合だけ、新規 POST を HTTP 503 で停止します。戻り値はその停止を解除する関数です。停止できない場合は `undefined` を返し、処理は継続します。読み取りとイベント配信は維持されます。保守を中止する場合は解除関数を呼び、終了する場合は `close()` を呼びます。

### チャットの操作とタイトル

- 入力欄の「＋」で画像、UTF-8のテキストファイル（128 KiB以下）、サイドチャット、コマンド一覧を選択できます。テキストファイルは送信時に名前と本文を質問に含めます。通常の会話では履歴にも残ります。添付とスラッシュコマンドの併用はできません。
- タイトル横の編集ボタンまたは `/rename` で会話名を変更できます。タイトルは会話のメタデータに保存し、モデルへ渡す履歴には追加しません。
- 自動命名は既定で無効です。`serveWeb` の `autoTitle` に関数を渡すと、通常の新規会話で最初のタスクが成功し、まだタイトルがない場合に一度だけ呼びます。引数は userId、conversationId、model、prompt、answer、signal です。ホストが生成方法、モデルの選択と利用枠を管理します。タイトルを返さない場合や失敗時は元の表示を保ちます。生成中の手動編集も優先します。

### 会話の切り替えと予約結果

- `/new` と `/temp` は新しい通常会話と一時チャットの入力画面を開きます。記憶管理が有効な場合、`/memory` で管理画面を開けます。
- `schedules.resultLimit` に正の整数を設定すると、予約ごとに指定件数の実行履歴を保持します。`execute` が返した文字列を成功時の結果として「予約・実行結果」に表示します。永続ストアを使う場合は結果も保存されます。予約を削除すると履歴も削除されます。結果保存時は予約種別の変更を受け付けません。
- 予約の実行中は `pauseIfIdle()` による保守開始を保留します。ホスト終了時は進行中の予約の終了を待ちます。
