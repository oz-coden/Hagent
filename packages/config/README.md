# @hagent/config

ホストが定義する設定を検証し、指定した順で合成する。設定を変更できる利用者と対象はホストが決める。環境変数の読込、DB の作成、外部通信は行わない。

```js
import { config } from "@hagent/config";

const host = { layer: "host", id: "app" };
const settings = config({
  schema: {
    version: 1,
    fields: {
      output: {
        type: "number", integer: true, min: 1, max: 8192,
        default: 8192, layers: ["host", "request"], merge: "min", apply: "next"
      }
    }
  },
  history: 10,
  authorize(actor, target, operation) {
    return actor === "admin" || operation === "read" || target.layer === "request";
  }
});
const initial = settings.read("admin", host);
settings.replace("admin", host, initial.revision, { output: 2048 });
settings.resolve("member", [host], { output: 4096 }); // { output: 2048 }
```

## 契約

- 認証済みの actor、対象の layer と id、必須レイヤーとその順序はホストから渡す。利用者が任意の path を指定できる設計では必須の制約を飛ばせる。フィールドの読取権限が異なる場合は別の対象に分け、スキーマの公開範囲もホストで制御する。
- schema() は入力 UI に使える定義のコピーを返す。既定値から順に replace、min、and、intersection、union を適用する。既定値も制約に含む。管理者専用の固定値は layers を host のみにする。最後の request は一回限りで永続化しない。
- reference は選択可能な参照名だけを扱う。実際の秘密値の解決は信頼できるホストで行う。通常の文字列や設定履歴に秘密値を入れない。string と list の上限はそれぞれ UTF-16 コード単位と要素数。
- read の values は対象単体の上書き。replace は対象の全項目を置換し、省略した項目は継承に戻る。更新のたびに現在の revision を渡す。history は過去の値を返し、restore は指定した版を新しい版として書き込む。任意の validate は同期的に検査し、不整合なら例外を投げる。
- subscribe は保存後に対象、変更キー、反映時期の一覧と版番号を同期通知する。通知の完了は待たず、例外と Promise の拒否を onError に渡す。通知の失敗で保存結果は変わらない。live、next、restart の反映処理はホストが行う。同期通知内からの再書き込みは拒否する。読み込む版がスキーマと異なる場合はエラーになる。移行には別の保存先で新しい型への変換・検証を行う。
- store は同期の get と set を持つ専用 Map または @hagent/storage-sqlite の table を渡す。既定はメモリ。書き込みプロセスは1つに限定する。複数プロセスをまたぐ排他制御は提供しない。

## ローカル設定画面

`settingsConsole` は指定した文字列項目をブラウザで編集します。上書き解除は null です。値の検証と版番号を条件とする原子的な保存はホストが行います。次の例は単一プロセスのメモリ内で動きます。

```js
import { settingsConsole } from "@hagent/config";
let revision = 0;
const values = {};
const panel = await settingsConsole({
  keys: ["title"],
  read: () => ({ revision, values, inherited: {title: "Assistant"} }),
  write(patch) {
    if (patch.revision !== revision) throw Error("Stale revision");
    if (Object.hasOwn(patch.changes, "title")) {
      const title = patch.changes.title;
      if (title === null) delete values.title;
      else if (title.length <= 100) values.title = title;
      else throw RangeError("Title too long");
    }
    return { revision: ++revision };
  },
});
// panel.url を管理者だけに提示し、作業後に await panel.close() を呼ぶ。
```

127.0.0.1 の一時ポートで起動します。port、ttl（ミリ秒、既定30分）を指定できます。URL は書き込み権限を持つので共有ログに記録しないでください。秘密値は keys に含めません。専用画面には低水準の `settingsServer` を使えます。assets は認証前に公開される静的ファイルです。snapshot と update は同期関数とし、ホストで返却項目と書き込み内容を制限してください。
