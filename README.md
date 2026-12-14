# Hargeness

Node.js のアプリにエージェントを組み込むための TypeScript ランタイム。モデル通信、操作、利用者との入出力をそれぞれ独立に選べます。最初のプレビューでは、ブラウザまたは端末からテキストと純粋な計算を扱います。

## ブラウザから開発する

日常の開発には [Studio の導入手順](docs/studio.md) に沿って `npm run studio` を使います。専用の Git 作業コピー、依存関係、ビルド出力を次の依頼に引き継ぎます。会話の再接続、モデル選択、金額とトークンの予算管理に対応します。[設計とロードマップ](docs/studio-design.md) を参照してください。

[モデル経路・会計・記憶・Webの設定](docs/services.md) では、Studioと外部アプリで共通のサービスを使う方法を説明します。

[Ubuntuでの導入・操作手順](docs/ubuntu.md) に沿って `npm run develop` を使うと、依頼単位のコピーでソースを調査・編集し、登録されたビルドやテストを実行できます。ブラウザから変更内容と実行結果を確認し、Gitパッチを保存できます。永続記録にはSQLite、コマンドの隔離にはDockerを使います。合成Providerによる演習にはAPIキーが不要です。

## プレビューを試す

Node.js 24.24.0 以降の 24 系または 26.15.0 以降の 26 系と npm を使用します。リポジトリのルートで実行してください。npm 公開前のためソースからビルドします。

```bash
npm ci --ignore-scripts
npm run build
npm run cli -- /square 12
```

初期設定ではネットワーク通信を行わないデモ用 Provider が動き、計算結果は 144 です。通常の文章はそのまま返します。対話モードは `npm run cli`、終了は `/quit`、割り込みは Ctrl+C です。

### ブラウザで使う

パスワードマネージャーなどで起動ごとに新しいランダムなキーを用意します。半角英数字、ハイフン、アンダースコアで 32〜128 文字です。API 鍵とは必ず別の値にしてください。

```bash
read -rs -p 'Session key: ' HARGENESS_SESSION && echo
export HARGENESS_SESSION
npm run web
```

[ローカル画面](http://127.0.0.1:8787) で同じキーを入力します。別端末からは Ubuntu ホストへ `ssh -N -L 8787:127.0.0.1:8787 user@host` で転送し、ブラウザでは同じ URL を使います。ポートはサーバーの `PORT` で変更できます。

- `/square 12` で計算、`/wait` で10秒待つ間に「中止」を試せます。
- 閲覧できる直近6往復までを次の依頼に含めます。過去の依頼に対する閲覧権を確認できなければ、会話の履歴を破棄します。画面の再読み込みで表示は消えますが、同じキーの会話はサーバーのメモリに残ります。別の会話を始めるには新しいキーで再起動してください。
- 接続は起動から1時間で終了します。20秒間の生存通知途絶で実行中の依頼を取り消します。背面タブの休止にも注意してください。
- ファイル操作、シェル、永続保存を提供しません。公開ネットワーク向けのサーバーではありません。

### OpenAI を明示的に選ぶ

**従量課金が発生し得ます。** 本文、直近の会話、計算結果を OpenAI に送ります。外部に送れない情報を含めないでください。鍵はホストの環境だけに設定します。

```bash
read -rs -p 'API key: ' OPENAI_API_KEY && echo
export OPENAI_API_KEY
export OPENAI_MODEL=gpt-4.1
export HARGENESS_PROVIDER=responses
npm run web
```

Chat Completions は `HARGENESS_PROVIDER=chat`、ローカルに戻す場合は `HARGENESS_PROVIDER=demo` を指定します。CLI でも同じ設定を利用できます。終了後は `unset OPENAI_API_KEY OPENAI_MODEL HARGENESS_PROVIDER HARGENESS_SESSION` でシェルから設定を外せます。

ローカルアプリは1依頼あたり最大4試行、各試行の出力上限は2,048トークンです。金額上限や請求管理はありません。使用量の欠測は「—」または「?」です。中止前に送信したリクエストの課金を取り消すことはできません。

## 開発者向け

| パッケージ | 役割 |
| --- | --- |
| [hargeness](packages/core) | 実行枠、期限、Tool 検査、認可、使用量 |
| [@hargeness/provider-openai](packages/provider-openai) | Responses、Chat Completions |
| [@hargeness/provider-openrouter](packages/provider-openrouter) | OpenRouterの経路制約、Tool継続、使用量照会 |
| [@hargeness/tool-web](packages/tool-web) | Web検索、HTTPSページ取得、現在の天気 |
| [@hargeness/interface-web](packages/interface-web) | ループバックの Web プレビューと開発画面 |
| [@hargeness/interface-cli](packages/interface-cli) | 単発・対話実行と割り込み |
| [@hargeness/service-runtime](packages/service-runtime) | 開発依頼の受付、結果保存、サービスの公開契約 |
| [@hargeness/storage-sqlite](packages/storage-sqlite) | 永続Journal、会計・予算、外部利用枠、長期記憶 |
| [@hargeness/tool-workspace](packages/tool-workspace) | 作業コピー、登録コマンド、Git差分 |

[設計と開発手順](docs/development.md) · [検証とレビューの観点](docs/validation.md) · [最小の外部利用例](tests/consumer.ts)

## ライセンス

Hargeness は [MIT License](LICENSE) で提供します。各 npm パッケージに同じライセンス全文を収録しています。第三者の依存パッケージにはそれぞれのライセンスが適用されます。
