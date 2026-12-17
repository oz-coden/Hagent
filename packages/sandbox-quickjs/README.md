# @hagent/sandbox-quickjs

通常の JavaScript と非同期 Program を新しい QuickJS WASM ランタイムで実行する単発 Worker です。標準入出力で改行区切り JSON を交換します。通常実行では console.log と log を提供し、Program では actions、state、agent、notify の要求をホストに中継します。ファイル、ネットワーク、プロセス操作をゲストに直接公開しません。

公式 Manager を使う場合は `@hagent/sandbox-manager` の依存として導入されます。独自の隔離ホストを構築する場合は `npm install @hagent/sandbox-quickjs` で導入できます。次の例は Worker を起動せず、指定した制限を検証して既定値と統合します。

```js
import { workerLimits } from "@hagent/sandbox-quickjs";

const limits = workerLimits({ calls: 0 });
console.log(limits.calls, limits.frameBytes);
```

必ず隔離環境の中で起動してください。本パッケージだけで OS の隔離は行いません。Linux では @hagent/sandbox-manager、クライアントには @hagent/sandbox を使います。workerPath と workerModules は管理サービスが必要なファイルを特定するための関数です。

| WorkerLimits | 既定値 | 対象 |
| --- | ---: | --- |
| sourceUnits | 10000 | 前置部分込みの UTF-16 コード単位 |
| sourceBytes | 60000 | コードの UTF-8 バイト |
| frameBytes | 65536 | JSON と終端改行を含む各フレーム |
| memoryBytes | 33554432 | QuickJS ヒープ |
| stackBytes | 524288 | QuickJS スタック |
| cpuMs | 5000 | 評価の経過時間。RPC 応答待ちを除く |
| calls | 24 | Program の RPC 数 |
| outputBytes | 4096 | 結果の JSON バイト |
| logBytes | 12000 | ログの JSON バイト |

workerLimits で設定を検査します。通信上限とログ上限は既定値より小さくできます。結果が上限を超える場合は失敗し、予算を使い切ったログは省略します。文字数とバイト数の条件は通常実行と Program で共通です。実行環境側の総メモリと実時間の制限も必要です。
