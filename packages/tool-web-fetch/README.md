# @hagent/tool-web-fetch

`get_web_page` は HTTP(S) の静的な HTML、XHTML、プレーンテキストを読み取ります。JavaScript は実行しません。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/tool-web-fetch @hagent/core
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { webFetch } from '@hagent/tool-web-fetch'; console.log(typeof webFetch)"
```

## 使用例

次の例は example.org へ実際に HTTPS リクエストを送ります。ネットワーク接続が必要です。

```ts
import { invokeTool } from "@hagent/core";
import { webFetch } from "@hagent/tool-web-fetch";

const permitted = new Set(["https://example.org/"]);
const tool = webFetch({ allow: url => permitted.has(url) });
const first = await invokeTool(tool, { url: "https://example.org/" });
if (first.pageId) {
  const lines = await invokeTool(tool, { pageId: first.pageId, find: "domain", contextLines: 2 });
}
```

- ホストは同じ権限範囲ごとにインスタンスを作ります。allow(url, previous) で依頼や検索から得た URL と許可する転送先を判定します。再表示でも転送経路全体を再認可します。外部ページの記述は信頼せず、raw の HTML をそのまま画面に挿入しないでください。
- 標準ポート限定、転送は 4 回まで、非圧縮 1 MiB までです。公開アドレスを検査し、接続先に固定します。transport は信頼できるホストが試験や独自接続用に指定するオプションです。Tool の制限時間は 15 秒です。
- format は markdown（既定）、text、raw。mainContentOnly は既定で true です。本文の候補には article や main を使います。抽出方法は extract で差し替えられます。raw は変換前のソースを行番号付きで返します。
- url または pageId の一方を指定します。startLine と endLine は両端を含む 1 始まりです。find は大小文字を区別しない部分一致、contextLines は前後の行数です。出力は最大 14,000 UTF-16 コード単位で、長い単一行の末尾は省略されます。
- 直近 8 件を既定で 5 分間メモリに保持します。default は URL と抽出条件に一致する最新の保存結果を利用し、refresh は新しい ID で再取得します。no-store は読み書きせず ID も発行しません。一時チャット用のインスタンスは終了時に破棄してください。

同じ URL と抽出条件で並行取得が成功した場合、後から開始した取得を次の通常表示に使います。先に開始した取得が遅れて完了しても、保存期間と件数の範囲内で各結果を別々の pageId から参照できます。
