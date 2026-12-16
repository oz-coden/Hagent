# @hargeness/tool-shell

POSIX ホストでコマンドを実行する Tool です。信頼できる専用環境でのみ登録してください。

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で ESM として利用します。npm 公開後の導入コマンドは `npm install @hargeness/tool-shell` です。

```js
import { shell } from "@hargeness/tool-shell";

const tools = [shell({ cwd: ".", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 30000 })];
```

run の tools に渡すと、モデルは実行ユーザーの権限で任意のコマンドを実行できます。cwd は開始位置です。env 省略時は親の環境を継承します。標準出力・標準エラー、終了コード、シグナル、期限切れ、切り詰めの有無を含む ShellResult を返します。`invokeTool` からは `result.stdout` などを直接参照できます。モデルへの返却時に Core が JSON に変換します。

[公開前のビルド手順と組み合わせ例](https://github.com/oz-coden/Hargeness#readme)
