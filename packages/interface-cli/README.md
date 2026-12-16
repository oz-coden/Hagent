# @hagent/interface-cli

任意の Provider を使って依頼を1件処理します。本文は標準出力、進捗は標準エラーに出力し、Ctrl+C で取消を要求します。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/interface-cli
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { cli } from '@hagent/interface-cli'; console.log(typeof cli)"
```

## 使用例

```js
import { cli } from "@hagent/interface-cli";

export function ask(provider, model, prompt) {
  return cli(prompt, { provider, model, maxTurns: 5 }, {
    progress: text => process.stderr.write(text),
  });
}
```

戻り値は Promise<Result> です。引数解析と終了コードはホストが決めます。実行例はリポジトリの examples/develop.mjs にあります。

[ソースからのビルド手順と組み合わせ例](https://github.com/oz-coden/Hagent#readme)

## 継続セッション

session({ agent, limits, temporary, temporaryTools, terminal }) は同じ会話に対する submit、cancel、clear、close を提供します。実行中の submit は追加入力、再開待ちでの submit は手動再開になります。clear と close は非同期です。一時チャットの履歴はセッション内だけに残ります。画像は submit(prompt, images) の新規 Turn に渡します。

一時セッションでも limits の maxRequests、maxCalls、deadline を適用します。自律再開は無効です。agent の準備が失敗した場合、submit の Promise は拒否され、次の依頼は直前に正常完了した履歴から開始します。

## 履歴を分ける

継続セッションでは完了したやり取りを単位として操作できます。以下はホストプログラムから呼ぶ API です。コマンド名や入力文字列の解釈はホストが決めます。

```js
const main = session({ agent });
await main.submit("設計案を作ってください");
const point = main.completed;
const side = main.side();
try {
  await side.submit("この用語を説明してください");
} finally {
  await side.close();
}
const alternative = main.branch(point);
try {
  await alternative.submit("別の設計も検討してください");
  await main.submit("実装手順を作ってください");
  main.rewind(point);
  await main.clear();
} finally {
  await alternative.close();
  await main.close();
}
```

rewind(n) は先頭から正常完了した n 件を残します。branch(n) と side(n) はその時点までの履歴を複製し、省略時は現在の完了分をすべて引き継ぎます。実行中と再開待ちの間はこの 3 操作を拒否します。side は一時モードで、元のセッションに結果を追加しません。一時モードからの分岐も一時モードです。子セッションごとに close を呼んでください。履歴操作はファイル変更や利用実績を取り消しません。
