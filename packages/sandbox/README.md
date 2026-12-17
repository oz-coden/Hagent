# @hagent/sandbox

ホストが用意した隔離環境でコードや Program を実行します。QuickJS 用の Unix ソケットクライアントと、独自 Runtime を組み込むための型を提供します。パッケージの導入だけでは隔離環境は起動しません。サービスが停止しても Shell やホスト上の JavaScript で再実行しません。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/sandbox
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { quickJS } from '@hagent/sandbox'; console.log(typeof quickJS)"
```

## 使用例

## 通常のコード実行

QuickJS の例では、下記の接続仕様を満たす管理サービスを事前に起動し、`/run/example/sandbox.sock` を実際のソケットのパスに置き換えてください。

```ts
import { quickJS, execute, sandboxTool } from "@hagent/sandbox";

const runtime = quickJS("/run/example/sandbox.sock");
const { value, logs } = await execute(runtime, "6 * 7");
const codeTool = sandboxTool(runtime);
```

通常実行は Program の呼び出し機能を持ちません。execute_code を公開するかどうかはホストが決めます。実行ごとに新しい環境を作り、終了時に破棄するのは Runtime 側の契約です。独自 Runtime は execute({ code, signal, program }) で JSON 値と文字列配列を含む { value, logs } を返します。時間・メモリ・ネットワーク・ファイルアクセスの制限やプロセスの終了は環境側で実施してください。

## Program の登録と実行

```ts
import { programs, quickJS } from "@hagent/sandbox";

const host = programs(quickJS("/run/example/sandbox.sock"));
host.register("counter", `
  const count = (await state.get("count") ?? 0) + 1;
  await state.set("count", count);
  return { name: input.name, count };
`);
const result = await host.run({ id: "counter" }, {
  stateKey: "task-1",
  input: { name: "example" }
});
```

run の第1引数は { id } または { code } です。登録先は既定でメモリです。保存する場合は第2引数で programs(runtime, { catalog: db.table<string>("programs"), state: db.table<State>("states") }) のように専用テーブルを渡します。同じ ID は実行開始時に最新のコードに解決されます。権限の異なる利用者やタスクの保存領域を分け、信頼の異なる利用者が予約済みのコードを置換できないようにします。

## ホストが許可する操作

ホストは run の第2引数で必要な機能だけを渡します。任意の authorize({ method, args }, signal) は各呼び出しと通知直前、状態確定直前に評価され、明示的な true の場合だけ許可します。状態確定は state.commit、Tool の呼び出しは actions.call として判定します。

| Program 内の API | ホスト設定と動作 |
| --- | --- |
| input | ホストが指定した JSON。既定は null |
| tools.call(name, args) または actions.call(name, args) | tools 配列に含まれる Tool を引数・出力検証付きで実行。戻り値は JSON |
| agent.run({ prompt, data }) | agent.run に渡したホスト関数。許可した Tool を使う推論を接続 |
| agent.generate({ prompt, data }) | agent.generate に渡したホスト関数。Tool なしの単発推論を接続 |
| state.get / set / delete | stateKey を指定した場合のみ。未設定は null。32 キー、合計 16 KiB まで |
| notify(message) | notify または delivery を指定した場合だけ 1 件、最大 maxNotificationCharacters 文字の通知を予約（既定 1,900） |
| log(message) | QuickJS Worker が結果に付ける診断用ログ。送信・保存はホストが判断 |

Agent は両方式を合わせて 1 実行 1 回までです。モデル・費用枠・許可 Tool・再帰制限はホストが設定し、渡された signal を下流へ引き継ぎます。状態キーの同時使用は同じ programs インスタンス内で拒否します。保存先は同期式の単一書き込み元を想定します。

通知の上限は Unicode コードポイント単位で、0 以上の安全な整数を指定します。超過時は `NOTIFICATION_LIMIT` を返します。結合文字や複数のコードポイントによる絵文字は複数として数えます。引数全体の JSON 上限（UTF-8 で 24,000 バイト）や Worker の通信上限は別途適用されます。配送先の仕様に応じた分割はアダプター側で行います。

### Tool の実行制御

Core 0.1.2 以降が必要です。`actions.call` とその別名 `tools.call` は、ホストが渡した `control` と `onMeasure` を Core の `invokeTool` に渡します。制御を指定した場合は実行直前にも Program の権限を確認します。認可関数は複数回の呼び出しに対応させてください。

```js
// ホストが同じ利用者・公開範囲の直接実行と Program に同じ制御を設定する例
const policy = { control, onMeasure };
await invokeTool(tool, args, { ...policy, authorize: authorizeTool });
await host.run({ id }, {
  ...policy, tools: [tool], authorize: authorizeProgram,
  maxNotificationCharacters: 2400, delivery,
});
```

外側の run_program の制御は内部の Tool に自動継承されません。親が占有する資源を子が待つ構成を避けてください。操作 ID で重複を抑止する場合はホストが副作用ごとに異なる ID を発行し、同じ操作の再試行でのみ再利用します。各内部呼び出しには個別の Core 実行 ID が割り当てられます。

Program は呼び出しを順に await します。拒否・失敗した呼び出しがあれば Program を失敗させます。成功後に通知を送り、続いて状態を確定します。取消・失敗時の未確定状態は破棄します。通知後に状態保存が失敗する可能性があります。通知や Tool の外部作用の取り消し、完全な重複防止は保証しません。自動再試行は行いません。

## Agent への公開

- programTool(host, allow) は登録済み ID の実行用です。allow(id, input, signal) は拒否時に false、許可時にその実行で使える ProgramOptions を返します。
- programManagementTools(host, ["create", "update", "delete"], allow) は指定した管理操作だけを提供します。allow(change, signal) で ID、コード、変更前の内容と操作を検査します。コードを作成する権限と実行権限は独立です。
- 予約はホストが Scheduler に登録します。Agent に予約を許可する場合は、スケジュール、実行するコード、権限と通知先をホストで検査します。永続ストレージへのコードや入力の保存範囲に注意してください。

## QuickJS 接続仕様

実行ごとにホスト指定の Unix ソケットへ接続し、UTF-8 の改行区切り JSON を交換します。1 フレームは改行を含め 65,536 バイトまでです。公式の @hagent/sandbox-manager と @hagent/sandbox-quickjs または互換サービスを利用できます。

- 通常は { code } を送り、{ ok: true, result: string, stdout: string[] } を受け取ります。
- Program は { program: true, code } を送ります。Worker は非同期関数本体として評価し、actions、agent、state、notify、log を提供します。クライアントが tools と input の定義を前置するため、この2変数は再宣言できません。
- 呼び出しは { type: "call", id, method, args } で、id は 1 から順に増えます。ホストは { id, ok: true, value } を返します。最終結果は { type: "result", ok: true, value, logs } です。エラーや不正なフレームで接続を終了します。
- コード上限は前置部分込みで 10,000 UTF-16 コード単位です。既定の待機期限は通常 11 秒、Program 175 秒、Program の最大呼び出し回数は 24 回です。Worker 固有の制限がさらに適用されます。


## 通知の永続化

`@hagent/delivery` のキューに登録する場合は notify の代わりに delivery を指定します。キューには本文を保存しません。

```js
import { programDelivery } from "@hagent/sandbox";

const delivery = programDelivery(queue, {
  id: occurrenceId, owner, contentId, at: scheduledAt,
  destinations: [{ adapter: "notify", target }]
}, putImmutable);
await host.run({ id: "forecast" }, { stateKey, authorize, delivery });
```

同じ予定回の再試行ではホストが生成した同じ ID、宛先、予定時刻を使います。putImmutable(contentId, text, signal) は同じ本文の再保存を許し、異なる内容での上書きを拒否する実装を渡します。保存の前後で状態確定と通知の権限を確認し、配送登録の後に状態を確定します。送信直前の再認可は配送側でも行います。独立したストア間の一括確定は保証されません。未参照の本文の整理と配送履歴の保持はホストが担当します。

## 通信上限

`quickJS(path, { sourceUnits, sourceBytes, frameBytes })` で上限を引き下げられます。公式 Manager の limits と同じ値を渡してください。前置コード込みの UTF-16 コード単位、コードの UTF-8 バイト数、JSON エスケープ後の改行込みフレーム長をそれぞれ判定します。既定は 10,000 単位、60,000 バイト、65,536 バイトです。応答と RPC もフレーム制限の対象です。以前の管理サービスに独自の小さい入力上限がある場合は frameBytes も合わせます。
