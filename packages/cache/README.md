# @hagent/cache

JSON 互換の値を有効期限付きで保存します。Core などの他パッケージを必要としません。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/cache
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { createCache } from '@hagent/cache'; console.log(typeof createCache)"
```

## 使用例

```ts
import { createCache, toolKey } from "@hagent/cache";

const cache = createCache<string>({ ttlMs: 60_000, maxEntries: 256 });
const request = { scope: "public", key: "city=Yokohama", authorize: () => true };
const tool = { name: "weather", cacheable: true };
await cache.loadTool(tool, request, async () => "sunny");
cache.invalidate({ scope: request.scope, key: toolKey(tool.name, request.key) });
```

load(request, loader) は汎用の取得処理です。loadTool は cacheable が明示的に true の場合だけキャッシュを使い、毎回ホストの authorize を確認します。未取得の値を読み込んだ場合は保存・返却の前にも再確認します。進行中の処理に合流した呼び出しも各自の権限で再確認します。no-store でも取得前後に認可するため、判定に課金や回数の消費を含めないでください。公開情報以外は実際の閲覧権限を検査し、scope に利用者・権限範囲、key に引数・設定・バージョンなど結果を左右する情報を含めます。Tool 用キーは toolKey で生成します。汎用データと Tool は別の保存領域に分けてください。

| mode | 動作 |
| --- | --- |
| default | 同じ範囲・キーの進行中の処理を共有し、有効な保存値を利用します。 |
| refresh | 保存値を読まず、成功時に更新します。同時の強制更新は共有します。 |
| no-store | 進行中の処理も保存値も利用せず、書き込みません。 |

例外と ok が false の結果は保存しません。invalidate は進行中の書き込みも無効化します。保存エラーは onError に通知します。処理の共有は同一インスタンス内に限られ、最初の loader の取消や失敗は待機中の呼び出しにも伝わります。

既定はメモリ、256 件、JSON 化したレコードの合計 8 MiB です。保存時と prune() で期限切れを削除し、上限超過時は保存時刻の古い順に削除します。保存領域を走査するため小規模なキャッシュ向けです。永続化には専用テーブルを `store: db.table<CacheEntry<string>>("weather")` のように渡せます。独自ストアは同期式の get、set、delete、values を提供してください。一時チャットには会話ごとに独立したメモリ保存を使い、終了時に破棄します。
