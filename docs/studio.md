# Studio を Ubuntu で運用する

単一利用者の開発用サーバーです。ブラウザでプロジェクトと会話を切り替え、モデルへの依頼、進捗確認、中止、記録の参照、累積パッチの取得ができます。設定で許可した操作は都度確認なしで実行します。初めて試す場合は同梱サンプルと専用の空の状態ディレクトリを使用してください。

## 合成デモを起動する

Ubuntu 24.04 x86-64、一般ユーザー、Node.js 24.24以上の24系または26.15以上の26系、npm、Git、Python 3、OpenSSL、ローカルDocker Engine（cgroup v2、標準seccomp）を用意します。[コンテナの前提](ubuntu.md#1-準備)も確認してください。Dockerを操作できる利用者には強い権限があります。専用ホストで運用し、ホストのファイルを第三者と共有しないでください。

リポジトリのルートから実行します。イメージは初回に取得してローカルIDを固定します。

```bash
npm ci --ignore-scripts
npm run build
image=node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
docker pull "$image"
export HARGENESS_IMAGE="$(docker image inspect --format '{{.Id}}' "$image")"
export HARGENESS_STATE="$HOME/.local/state/hargeness-studio"
install -d -m 700 "$HARGENESS_STATE"
export HARGENESS_SESSION="$(openssl rand -hex 32)"
printf '%s\n' "$HARGENESS_SESSION"
npm run studio
```

別端末からは `ssh -N -L 8788:127.0.0.1:8788 user@ubuntu-host` で転送します。ブラウザで [Studio](http://127.0.0.1:8788) を開き、端末に表示したログインキーを入力します。ポート変更時はサーバーの `PORT` と転送の両側を合わせます。公開プロキシへの接続を想定していません。

1. `sample` を選び、`/prepare` を送信します。作業ブランチ作成、空配列の修正、ローカル依存のオフライン導入、ビルドを順に実行します。「実行記録」で各終了コードを確認し、「差分を保存」でパッチを取得します。
2. `demo-alt` に切り替え、`/wait` を送ってタブを閉じます。再度ログインして左側の会話を開くと、進行中または完了の状態が表示されます。切断だけでは中止しません。
3. サーバーを停止し、同じ状態ディレクトリで再起動します。元の会話で `/recall` を送信すると直前の依頼が表示されます。履歴「なし」では過去の回答をモデルへ送りません。
4. `/verify` を送ると、先に生成した dist と node_modules を使ってテストし、成功時にコミットします。`/status` でブランチとHEADを確認します。初期設定ではリモート送信を無効にしています。デモの `/prepare` は初期状態向けです。繰り返す場合は別IDで初期化します。

合成デモの入力は固定の練習用コマンドです。通常の文章による開発には下記のモデル設定が必要です。単発の承認付き編集には [npm run develop](ubuntu.md) を使えます。

## 自分のプロジェクトを登録する

[設定例](../apps/studio/example.json) を作業ツリーと状態領域の外にコピーします。各案件を `projects` 配列の別要素にします。サーバー停止後に変更し、`npm run studio -- /absolute/path/studio.json` で起動します。

- `id` は英数字・ハイフン・下線で1〜64文字。SQLite、Gitリポジトリ、出力、月次予算を区別します。`root` は設定ファイルからの相対パスまたは絶対パス。専用の信頼できる取り込み元を指定します。状態領域とは親子関係にならないようにします。
- `allow` に初回に持ち込むファイルを列挙します。すべて編集・削除可能で、モデル・登録コマンドへの開示対象です。`createUnder` は追加・移動先を許可するディレクトリです。空配列で初期リスト以外の作成を禁止し、ドット1文字で対象ツリー内の全有効パスを許可します。取り込み元への書き戻しはありません。既存IDで取り込み元、初期ファイル一覧、リモートURL、基準コミットを変更できません。別IDを使ってください。
- 対象は最大5,000ファイル、1ファイル1 MiB、合計32 MiBまでのUTF-8テキストです。パスは相対240文字以内、要素の先頭は英数字か下線、続きは英数字と `_.@+-`。隠しファイル、秘密候補、リンク、特殊ファイルは対象外です。検出には限界があるので、取り込み前に内容を確認してください。モデルは一覧、分割読取、ダイジェスト付きの書換え・一意置換・作成・移動・削除を使えます。
- `persist` はコマンド間で維持するトップレベルディレクトリ名です。ソースと重複させません。状態領域のプロジェクト別 cache に置かれ、Gitには含めません。ブランチを切り替えても共有されるため、依存やビルド条件が変わったら再導入・再ビルドしてください。
- `commands` はコマンドIDから絶対パスの実行ファイルと引数列への対応です。`extra: true` はモデルからの追加引数を許可します。Nodeやシェルに付与すると隔離環境内の任意コード実行を許可します。各回にソースのコピーと永続出力を渡します。コマンドからソースに加えた変更は破棄します。`lockfile: true` の成功時のみ、通常ファイルの package-lock.json を検証して取り込みます。依存追加は package.json の編集、install、検査を順に依頼します。コマンド不要なら `commands: {}` とします。
- ネットワークは既定で none。例えば接続が必要な依存導入だけに次の設定を使えます。**bridge は宛先の限定を行いません。** パッケージや設定、スクリプトを信頼できる場合に限り、ホスト側で必要な送信先に絞ってください。イメージと永続出力に秘密を入れないでください。標準設定で渡す環境にはホストの鍵を含めません。

```json
{
  "install": {
    "exe": "/usr/local/bin/npm",
    "args": ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
    "network": "bridge",
    "lockfile": true
  }
}
```

### Git

既定では取り込んだ内容を初期コミットとするローカルリポジトリを作ります。既存プロジェクトへ変更を返すには、対象プロジェクトの設定に `remote` と `baseCommit` を追加します。基準には対象リモートから取得可能な40桁の完全なコミットSHAを指定してください。

```json
{
  "baseCommit": "0123456789abcdef0123456789abcdef01234567",
  "remote": { "url": "https://github.com/OWNER/REPO.git", "push": false }
}
```

初回は選択したファイルのGitオブジェクトと実行属性を照合します。選択外のファイルはインデックスで保持し、コマンドに渡しません。取得したGitの履歴・オブジェクトはホストの私有領域に残ります。モデルはブランチとコミットの概要を参照できます。URLは認証情報・クエリなしのHTTPSか、管理者が用意した信頼済みローカルbareリポジトリの絶対パスに限定します。HTTPS認証には、必要に応じて `remote.askpass` にホスト管理の専用実行ファイルの絶対パスを指定します。資格情報は対象リポジトリへの必要最小限に限定してください。

ブランチ作成と切替の対象は `work/<英数字で始まる英数字・下線・ハイフン>`。コミットは全編集を対象とします。fetchは追跡参照を更新します。自動マージは行いません。`push: true` は現在の work ブランチを同名へ送る権限を事前付与します。強制更新とmainへの直接送信は許可しません。依頼ごとの確認はないため、不要なら無効にします。デモの `/publish` は専用のテスト用リモートでのみ使用してください。パッチは初期基準から各依頼の完了時までの累積差分です。

### モデルと予算

`models` に一意なID、API（demo、chat、responses）、モデル名、入力・出力単価を登録します。同じAPI・モデルの重複はできません。OpenAIを使用するプロジェクトには `exportToOpenAI: true` を明示し、サーバーの環境に `OPENAI_API_KEY` を用意します。対応モデルは [Provider](../packages/provider-openai/src/index.ts) を参照してください。ログインキーとAPIキーは分けます。実際に送信すると従量課金され得ます。依頼、過去の会話、ファイル、実行出力が送信対象になります。

単価 `inputPerK` と `outputPerK` は千トークンあたりのマイクロ米ドル、`monthlyMicros` と `runMicros` は月・依頼の上限です。すべて正の整数で指定します。1米ドルは1,000,000マイクロ米ドルです。設定例はデモ専用の仮想値です。実運用では契約先の料金を確認してください。トークン上限 `monthlyTokens` と `runTokens` も同時に適用します。「使用量」でプロジェクト別のUTC月間の消費、予約、残枠、照合待ちを確認できます。[見積もりと復旧の仕様](studio-design.md) も参照してください。

## 常駐・停止・復旧

プロジェクトごとに同時1依頼です。別プロジェクトは独立して使用できます。1依頼の `runSeconds` は5〜86,400秒、コマンドの `seconds` は1〜7,200秒。1依頼は最大100試行、96回のToolラウンド、200呼び出しで、モデル応答の待機は各180秒です。タブを閉じてもサーバーの実行は続きます。明示的な中止やサーバー停止では取消を要求します。実行済みの変更・外部送信・課金は戻りません。

常駐には同じ一般ユーザーの systemd user unit を使えます。以下のパスを実際の配置に置き換え、Nodeの絶対パスは `command -v node` で確認します。設定と環境ファイルは本人専用の場所に置き、環境ファイルはモード600で、HARGENESS_STATE、HARGENESS_IMAGE、HARGENESS_SESSION をそれぞれ1行の NAME=value 形式で記載します。コマンド置換は展開されません。キーの変更は実行がないときに停止して行います。

```ini
[Unit]
Description=Hargeness Studio
[Service]
WorkingDirectory=%h/src/Hargeness
EnvironmentFile=%h/.config/hargeness/studio.env
ExecStart=/usr/bin/node apps/studio/main.mjs %h/.config/hargeness/studio.json
Restart=on-failure
RestartSec=10
TimeoutStopSec=180
[Install]
WantedBy=default.target
```

`~/.config/systemd/user/hargeness-studio.service` に置き、`systemctl --user daemon-reload`、`systemctl --user enable --now hargeness-studio` を実行します。ログは `journalctl --user -u hargeness-studio` で確認します。ログアウト中の起動が必要な場合は管理者と相談し、対象ユーザーの linger を有効化します。停止は `systemctl --user stop hargeness-studio`。バックアップは停止後に状態領域全体を保護して取得します。cache は非信頼の出力です。外部リンクを追わず、ディスク使用量を監視し、専用領域に容量上限を設けてください。

中断後は再ログインして履歴と「実行記録」を確認します。受付済みの依頼を自動再実行しません。未確定の操作があるプロジェクトは新規依頼を止めます。サーバー停止後に以下を実行し、操作IDを確認します。

```bash
node apps/studio/reconcile.mjs sample
```

当該コンテナの停止、作業ツリー、生成物、Gitのローカル・リモート参照などを照合します。実行済みの証拠がある場合のみ `node apps/studio/reconcile.mjs sample OPERATION_ID applied '確認根拠'`、未実行が確認できた場合のみ `applied` を `no-effect` に変えて記録します。根拠に鍵や個人情報を含めないでください。判断できない場合は保留を維持します。この操作は過去の回答や課金を確定するものではありません。
