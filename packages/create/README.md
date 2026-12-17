# @hagent/create

Hagent を使う編集可能な Node.js アプリを新しいディレクトリに生成します。生成後はこのパッケージに依存しません。Node.js 24.24 以降の 24 系または 26.15 以降の 26 系と npm を用意してください。

## API キーなしで動作確認する

空いているディレクトリ名を指定します。既存のディレクトリは上書きしません。

```sh
npm create @hagent@latest my-agent
cd my-agent
npm run doctor
npm start -- "Hello"
```

既定の CLI はローカルで `Demo: Hello` を返します。生成時の依存関係だけを確認する場合は `npx @hagent/create my-agent --dry-run` を使います。

## リポジトリから試す

リポジトリのルートで実行します。名前を省略すると my-agent を作ります。

```sh
npm run setup -- ../my-agent --interface cli
cd ../my-agent
npm run doctor
npm start -- "Hello"
```

必要に応じてワークスペースの依存関係を導入し、ビルド後に選択したパッケージと対応する内部依存を vendor にまとめます。生成先の package.json はこのローカル配布物を相対パスで参照します。別の場所で再現する際は vendor と package-lock.json を含めてコピーし、生成先で `npm ci --ignore-scripts` を実行してください。外部依存や旧版の固定依存は npm から取得します。リポジトリ更新後も既存アプリの vendor は変わりません。

## npm 配布版

対象のパッケージが npm に公開されている場合は、リポジトリの取得を省略できます。

```sh
npx @hagent/create my-agent --interface web --provider openai
```

npm 版は公開された互換範囲の依存関係を使います。両方の入口で同じオプションを利用できます。

| オプション | 動作 |
| --- | --- |
| --interface cli | 既定。引数を1回の依頼として処理し、端末に逐次表示 |
| --interface direct | Core の run で結果を受け取る最小のアプリ |
| --interface web | ローカル Web チャット。起動リンクは共有せず、Ctrl+C で終了 |
| --provider demo | 既定。入力をそのまま返す模擬応答。キー不要 |
| --provider openai | OpenAI Responses。OPENAI_API_KEY を使用 |
| --provider gemini | Google Gemini。GEMINI_API_KEY を使用 |
| --provider openrouter | OpenRouter。OPENROUTER_API_KEY を使用 |
| --dry-run | 生成先と直接依存を表示し、生成・インストールを省略 |
| --no-install | アプリの npm install を省略。リポジトリ版のビルドと梱包は実行 |
| --help | オプションを表示 |

外部 Provider を選んだ場合は生成先で .env.example を .env にコピーし、HAGENT_MODEL と対応する API キーを設定します。プロセスの環境変数を優先します。キーはコマンド引数に渡さないでください。依頼送信時に外部 API の費用が発生し得ます。

既存のディレクトリは空でも上書きしません。新しい名前を指定してください。インストールだけが失敗した場合は、生成先で `npm install --ignore-scripts` を再実行します。doctor は設定とモジュールの読み込みを確認し、認証やモデルへの通信は行いません。

[用途別ガイド](https://github.com/oz-coden/Hagent/blob/main/docs/getting-started.md)
