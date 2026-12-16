# @hagent/skills

Agent Skills のメタデータを検出し、本文や資料を必要に応じて読む Tool を提供します。

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系で ESM として利用します。npm からの導入コマンドは `npm install @hagent/skills` です。

サンプルは実行ディレクトリの `skills/review-tests/SKILL.md` を読みます。リポジトリのルートから試す場合は、ディレクトリを `./examples/skills` に変更してください。

```js
import { discoverSkills, skillTool } from "@hagent/skills";

const selected = await discoverSkills("./skills", ["review-tests"]);
const tools = [skillTool(selected)];
```

この例では skills/review-tests/SKILL.md を用意します。第2引数を省略すると直下の全件を検出します。run の tools に渡すと選択したディレクトリ内の資料をモデルに送信できます。信頼できる資料に限定してください。スクリプトの自動実行や権限付与は行いません。

[ソースからのビルド手順と組み合わせ例](https://github.com/oz-coden/Hagent#readme)
