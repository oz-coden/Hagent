# @hagent/tool-shell

POSIX ホストでコマンドを実行する Tool です。信頼できる専用環境でのみ登録してください。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/tool-shell
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { shell } from '@hagent/tool-shell'; console.log(typeof shell)"
```

## 使用例

```js
import { shell } from "@hagent/tool-shell";

const tools = [shell({ cwd: ".", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 30000 })];
```

run の tools に渡すと、モデルは実行ユーザーの権限で任意のコマンドを実行できます。cwd は開始位置です。env 省略時は親の環境を継承します。標準出力・標準エラー、終了コード、シグナル、期限切れ、切り詰めの有無を含む ShellResult を返します。`invokeTool` からは `result.stdout` などを直接参照できます。モデルへの返却時に Core が JSON に変換します。

[ソースからのビルド手順と組み合わせ例](https://github.com/oz-coden/Hagent#readme)
