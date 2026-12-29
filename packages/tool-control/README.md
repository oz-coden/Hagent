# @hagent/tool-control

ホストが操作の重複と資源ごとの同時実行を制御します。Core 0.1.2 以降の対応版で `run`、`invokeTool`、`tryInvokeTool` に同じ `control` を渡せます。導入だけでは制御は有効になりません。

```sh
npm install @hagent/core@^0.1.2 @hagent/tool-control
npm ls @hagent/core
```

既存のホストに組み込むときは、ホストと Tool が同じ Core を参照していることを確認します。下の例では再試行時に同じ operationId を使い、利用者が新しく依頼した操作には別の ID を割り当てます。

```js
import { invokeTool } from "@hagent/core";
import { memoryStore, toolControl } from "@hagent/tool-control";

const store = memoryStore();

export function send(tool, args, userId, operationId, authorize) {
  const { control } = toolControl({
    store,
    namespace: userId,
    operationId,
    defaults: {
      deduplicate: "operation",
      resource: ({ call }) => JSON.stringify(["channel", call.args.channel]),
      wait: "reject",
    },
    enforce: { limit: 1, saveResult: false },
  });
  return invokeTool(tool, args, { control, authorize });
}
```

ホストが検証した宛先を使い、同じ論理操作の再試行には元の操作 ID を引き継ぎます。新しい依頼には別の ID を割り当てます。1 Run に複数の操作がある場合は `operationId` に関数を指定し、ホスト側の操作台帳から解決します。モデルが生成した ID は再試行時に変わり得ます。外部サービスが冪等キーに対応していれば同じ ID を渡してください。

## 設定

項目ごとに `defaults`、`effects[sideEffect]`、`tools[名前]`、`enforce` の順に上書きします。副作用の指定がない Tool は unknown として扱います。設定はすべてホストが所有します。強制する条件は関連するキーや範囲も含めて enforce に指定します。

- `namespace` は必須です。固定値または関数でテナント、利用者、結果の公開先を区別します。`scope` に run、turn、またはチャットや Scope の識別子を返す関数を指定できます。省略時は名前空間全体が対象です。
- `deduplicate` は none（既定）、operation、arguments、独自キーを返す関数から選びます。arguments は Tool 名、キー順を正規化した JSON 引数、資源を照合します。同じ操作 ID や独自キーに異なる内容が来ると OPERATION_CONFLICT で拒否します。
- `duplicate` は reject（既定）、reuse、join から選びます。reuse は `saveResult: true` で保存した成功値を再利用します。結果は損失なく JSON に変換できる値に限定してください。join は同じ制御インスタンス内で進行中の処理に合流し、複製可能な結果を共有します。共有できない場合は拒否します。待機の取消は元の処理に影響しません。実行直前と結果の再利用・共有時には現在の権限を再確認します。
- `resource` は固定文字列か動的な関数です。省略時は Tool の concurrencyKey を使い、キーがなければ排他は行いません。false で無効化できます。資源は同じストア全体で共有されます。テナントごとに分ける場合はキーに含めてください。
- `limit` は資源ごとの同時実行数（既定 1）、`wait` は queue（空き待ち）、reject（即時拒否）、または待機上限ミリ秒です。待機は pollMs 間隔で再判定し、厳密な先着順は保証しません。全体の取消には AbortSignal を渡してください。Tool の timeoutMs は実行開始から適用されます。

## 記録と復旧

既定はインスタンス内のメモリです。再起動をまたぐ場合はホスト所有の専用 SQLite 接続を渡します。

```js
import { DatabaseSync } from "node:sqlite";
import { sqliteStore } from "@hagent/tool-control";

const db = new DatabaseSync("operations.sqlite");
const store = sqliteStore(db);
// 全ワーカーの処理終了後にホストが db.close() を呼びます。
```

- 操作キーと資源は SHA-256 で記録します。ハッシュから候補の照合は可能です。DB はアクセス制限し、結果保存を有効にすると平文の値も含まれる点に注意してください。`onReserved(id, request)` でホストの監査記録と関連付けられます。
- `inspect()` は結果を除くストア全体の管理用一覧です。pending は枠確保済み、running は実行段階、succeeded は成功、not-executed は未実行、unknown は結果不明です。unknown は同じ操作と資源を保留します。停止したワーカーの pending と running も自動解放しません。
- タイムアウト後も外部処理が継続する場合があります。前の処理の停止と外部の状態を確認した管理者だけが `resolve(id, "succeeded")` または `resolve(id, "not-executed")` を呼びます。判定できない場合は unknown として保留します。外部操作と記録更新は単一トランザクションにならず、厳密な一回限りの配送は保証できません。
- `retainMs` は完了後の保持時間、`maxRecords` はストア全体の完了履歴件数です。既定は無制限です。整理は操作や一覧取得時に行い、処理中や結果不明の記録は削除しません。削除後は同一操作でも再実行できます。共有するストアでは保持方針を統一してください。
- 組み込みストアはトランザクションごとに記録を走査します。大規模な運用では分割や独自の OperationStore を検討してください。transaction は同期コールバックを直列化し、成功時に全変更を原子的に確定、例外時に破棄します。組み込みストアは入れ子のトランザクションと Promise を返す編集関数を拒否します。外部ストアは確定後に Promise を解決できます。

## セッション単位の書き込みと一括実行

`sessionWrites(signal)` を同じ権限・結果の公開範囲を持つ一つのセッションに限定して作成します。run には family（操作の種類）、identity（正規化したJSON引数）、execute、unknown、classify を指定します。重複した呼び出しは実行中の結果を共有します。異なる引数も順次処理するには同じ lane を指定します。別レーンで開始済みの処理は停止しません。

classify は成功を retain、実行前の確実な失敗を retry、結果不明や権限失効を block に分類します。execute の例外は unknown で値に変換し、同じ family の新規操作を停止します。再試行時も実行権限を確認してください。セッションをまたぐ排他や永続化には toolControl を併用します。

`toolBatches({calls, batch, parallel, outputChars, perResultChars, previewChars})` は複数ラウンドにわたる呼び出し回数とJSON出力の合計を管理します。run(calls, signal, {execute, denied, failed}) は入力順に call、value、content を返します。各ハンドラーはJSON化できる結果を返してください。モデルには上限適用後の content のみを渡します。上限はUTF-16コード単位で、切り詰め表示も収まらなければ空文字になります。プレビューは既定で無効です。進行中の run への重複入場は拒否します。
