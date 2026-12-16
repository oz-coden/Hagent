# @hagent/tool-web-search

`webSearch(provider)` は検索サービスの数にかかわらず、モデルに一つの `web_search` を提供します。入力は query、limit（1〜10、既定 5）、mode です。出力は source と results（url、title、snippet）です。検索結果は外部の参照情報として扱ってください。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/tool-web-search @hagent/core
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { webSearch } from '@hagent/tool-web-search'; console.log(typeof webSearch)"
```

## 使用例

環境変数 `TAVILY_API_KEY` に API キーを設定します。次の例は外部サービスに接続し、契約に応じて利用枠を消費します。

```ts
import { invokeTool } from "@hagent/core";
import { tavily, webSearch } from "@hagent/tool-web-search";

const apiKey = process.env.TAVILY_API_KEY;
if (!apiKey) throw new Error("Missing TAVILY_API_KEY");
const provider = tavily({ apiKey, parameters: { search_depth: "basic" } });
const tool = webSearch(provider);
const result = await invokeTool(tool, { query: "Yokohama", limit: 3 });
```

[tavily](https://docs.tavily.com/documentation/api-reference/endpoint/search)、[brave](https://api-dashboard.search.brave.com/api-reference/web/search/get)、[exa](https://exa.ai/docs/reference/search) はそれぞれ apiKey、任意の fetch と parameters を受け取ります。Brave の parameters はクエリ文字列、他は POST の JSON に追加されます。認証、検索語と件数はホストの設定と入力から決まります。追加オプションの料金やデータの保存条件は各社の利用契約を確認してください。

独自サービスは SearchProvider.run(input, signal) を実装します。公式サービスも同じ関数で直接呼べます。複数候補の選択には @hagent/fallback の createFallback を渡せます。HTTP 失敗時の SearchError は status、service、retryAfter を持ちます。自動切り替えはホストの decide で許可します。mode はホストのキャッシュ制御用で、公式サービスは毎回通信します。Tool の制限時間は全候補を合わせて 30 秒です。
