# Ubuntuでブラウザから開発する

開発モードは一人の利用者が、許可したソースだけを対象にパッチを作るためのローカルサービスです。モデルとの会話、編集と実行の承認、差分の確認、実行履歴の照会をブラウザで行います。ホストの作業木は維持されます。

## 1. 準備

Ubuntu 24.04 x64、Node.js 24.24.0以降の24系または26.15.0以降の26系、npm、Git、Python 3、OpenSSLを使用します。実行機能にはローカルのDocker Engine、cgroup v2、標準のseccompプロファイルが必要です。Dockerを操作できるユーザーにはホストの強い権限があります。管理された専用ホストで、サーバーは一般ユーザーとして起動してください。

リポジトリ直下で実行します。Dockerの導入済み環境で、`/usr/bin/docker` からローカルデーモンを利用できることを確認します。

```bash
node --version
npm --version
/usr/bin/python3 --version
/usr/bin/git --version
/usr/bin/docker version
npm ci --ignore-scripts
npm run build
```

以下はCIと同じサンプル用イメージです。取得後にローカルのイメージIDを固定します。以後のコマンド実行でイメージを自動取得することはありません。

```bash
image=node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
docker pull "$image"
export HARGENESS_IMAGE="$(docker image inspect --format '{{.Id}}' "$image")"
```

独自イメージを使う場合は、Linux x64で実行でき、UID/GID 65534で読み取りと実行が可能なものを用意します。イメージに `VOLUME` を宣言せず、秘密や認証設定を含めません。実行には `/usr/bin/timeout`（`-k` 対応）、`/bin/sh`、PATH上の `mkdir`、`cp`、`chmod` が必要です。起動検査では `id`、`cat`、`ls`、`grep` と登録した各実行ファイルも確認します。検査は登録コマンドのビルド依存や作業ディレクトリの存在までは保証しません。

## 2. 外部APIを使わずに試す

状態ディレクトリは、対象ソースの外側にある本人専用のローカルディレクトリにします。セッションキーは起動ごとに新しく生成し、本人だけが見られる端末からブラウザに転記します。

```bash
export HARGENESS_STATE="$HOME/.local/state/hargeness"
install -d -m 700 "$HARGENESS_STATE"
export HARGENESS_SESSION="$(openssl rand -hex 32)"
export HARGENESS_PROVIDER=demo
printf '%s\n' "$HARGENESS_SESSION"
npm run develop
```

別端末のブラウザから利用する場合は、その端末からSSH転送を開始します。接続先は利用するUbuntuホストに置き換えてください。

```bash
ssh -N -L 8787:127.0.0.1:8787 user@ubuntu-host
```

1. [開発画面](http://127.0.0.1:8787) に接続し、セッションキーを入力します。キーをURLや依頼本文には含めません。
2. 「接続先と作業範囲」でファイル、送信先、事前許可を確認します。「空入力の不具合を修正する」を選び、送信します。
3. 最初の `test` を承認します。続いて `sum.mjs` の差分で初期値0の追加を確認し、編集、`build`、再度の `test` をそれぞれ承認します。拒否や中止もできます。
4. 終了コードが順に1、0、0となることを確認します。各コマンドを展開すると出力を読めます。「差分を確認」からパッチを保存します。
5. 同じ基準版の別コピーで適用を確認します。次はサンプルの場合です。パッチのパスを保存先に置き換えてください。

```bash
review="$(mktemp -d)"
cp -R apps/development/sample/. "$review/"
git -C "$review" init -q
git -C "$review" add .
git -C "$review" apply --check /absolute/path/to/changes.patch
git -C "$review" apply /absolute/path/to/changes.patch
git -C "$review" diff
```

停止はサーバーでCtrl+Cです。終了後は `unset HARGENESS_SESSION OPENAI_API_KEY` でシェルから秘密を外します。サーバーは1時間で終了します。ブラウザは5秒ごとに生存通知を送ります。20秒以上途絶すると実行中の依頼を取り消すため、長時間の背面タブ休止に注意してください。

## 3. 自分のプロジェクトを指定する

[設定例](../apps/development/example.json) を管理用の場所へコピーし、信頼できるホスト側で編集します。設定や鍵は送信対象に入れません。設定ファイルに記載された相対rootはそのファイルの場所から解決します。

| 設定 | 意味 |
|---|---|
| id | ワークスペースID。英数字、ハイフン、アンダースコアで最大64文字。別プロジェクトでは別IDを使用します。 |
| root / allow | 基準ディレクトリと取り込む既存ファイルの相対パス一覧。自分が所有し、取込中に他の書き手がいないコピーを用意します。 |
| writable / create | 編集対象と新規作成を許すパス。新規パスは両方に指定します。作成先が元の作業木にも存在しないことを確認してください。 |
| commands | IDごとのイメージ内の絶対実行パス、固定の引数配列、コピー内の相対cwd。空オブジェクトなら編集専用です。 |
| autoEdit / autoRun | 追加確認なしで編集できるパスと実行できるコマンドID。既定は空配列。稼働中はその範囲の全依頼に適用されます。 |
| runTokens / monthlyTokens | 依頼単位とUTC月単位のトークン予算。正の整数。 |

たとえばサンプルで `"autoEdit": ["sum.mjs"]` と `"autoRun": ["build", "test"]` を指定すると、送信後の4操作は自動で進みます。閲覧はallowで許可済みのファイルに限ります。依頼本文から権限を追加することはできません。

起動時に読み込んだ基準版から、依頼ごとに独立したコピーを作成します。会話には最大6往復の確定本文を利用します。前の依頼の編集は次の依頼に自動適用されません。採用したパッチを対象に反映して作業を続けるときは、サーバーを再起動して基準版を取り込み直してください。

モデルは `inspect_workspace`、`read_file`、`edit_file`、`git_diff`、`shell` を利用します。編集は旧内容のダイジェストと一意な文字列を使う置換または新規作成です。Git操作は差分生成とパッチ回収が中心です。元リポジトリの履歴や資格情報はコピーに含めず、commitやpushを自動実行しません。

### 大きな作業対象の確認

`inspect_workspace` は登録コマンド、既存パス、新規作成を許可したパスの順に、合わせて最大50件ずつ返します。最初は `{}` または `{"offset":0}` を渡し、続きは応答の `nextOffset` をそのまま `offset` に指定します。`null` で最終ページです。ファイルごとに編集可否と状態（未変更・変更済み・作成済み・作成可能）を返します。編集中も順序は変わりません。各ページの `revision` が異なる場合は同一時点の一覧として扱わないでください。ページ取得もTool呼び出し回数とモデル入力に含まれるため、対象は作業に必要な範囲に絞ります。

### モデル接続

合成Providerは同梱サンプルの固定演習を実行します。一般の依頼には独自Providerをホストから注入するか、OpenAIを明示的に設定します。OpenAIでは**従量課金が発生し得ます**。本文、履歴、Toolが返すソースや出力の外部送信を許可できる場合にだけ使用してください。送信対象を確認後、設定のidを `HARGENESS_EXPORT` に指定します。以下では例として `my-project` を使います。

```bash
read -rs -p 'API key: ' OPENAI_API_KEY && echo
export OPENAI_API_KEY
export HARGENESS_PROVIDER=responses
export OPENAI_MODEL=gpt-4.1
export HARGENESS_EXPORT=my-project
export HARGENESS_SESSION="$(openssl rand -hex 32)"
printf '%s\n' "$HARGENESS_SESSION"
npm run develop -- /absolute/path/to/config.json
```

Chat Completionsには `HARGENESS_PROVIDER=chat` を指定します。APIキーはコンテナへ引き継ぎません。実課金額、サービス側の保持、モデルの修正品質は環境に依存します。

## 4. 実行と復旧の境界

- 既存のUTF-8テキストは1件1 MiB、合計32 MiB、許可リストは新規を含め500件までです。パスの各要素は英数字またはアンダースコアで始まり、後続にピリオド、ハイフン、プラス、@も使用できます。隠しファイル、リンク、別マウント、鍵などは取り込みません。判定であらゆる秘密を発見できる保証はないため、一覧を事前に点検してください。
- 編集中は専用のメモリ上のコピーを使用し、確定した差分をSQLiteに保管します。編集提案は256 KiB、合計パッチは4 MiBまで。実行中の編集は再起動で失われます。
- コマンドごとに読み取り専用スナップショットから新しい一時領域へ複製します。出力ファイルの引継ぎが必要ならビルドとテストを同じ登録コマンドにまとめます。外部通信は無効です。必要な依存やツールは信頼できるイメージに用意します。イメージに秘密や自動マウントを含めないでください。
- 実行は非特権UID 65534、CPU 1個相当、メモリ1 GiB、64プロセス、作業領域256 MiB、60秒。標準出力と標準エラーの合計は1 MiBまでで、末尾16,000文字を返します。制限超過や取消時に実行結果が確定できなければ要照合になります。起動検査が失敗したときはDockerの利用権限、cgroup v2、イメージID、登録実行ファイルを確認してください。ホスト上の直接実行には切り替わりません。
- 予算はモデル試行前に入力のUTF-8バイト数、最大出力、固定分256とメッセージ当たり32を合算して予約します。計数がそろった段階で実測に切り替え、不明分は保留します。画面の残枠は同じIDの当月集計です。`reservation` は予算不足または台帳への予約失敗です。合成演習の計数はテスト用です。金額の保証や外部の請求停止機能はありません。
- 実行履歴は直近20件を表示します。同じ設定・基準版・モデルで再起動すると、新しいセッションから結果を再照会できます。承認は復活しません。受付済みの処理を再実行せず、中断や照合待ちを記録します。操作IDが表示された場合は、対応する記録と実行先を確認してから判断してください。強制終了後は残存コンテナや一時コピーも点検してください。
- SQLiteファイルには回答、差分、コマンド結果、使用量が保存されます。自動削除はありません。バックアップや保管期限はホスト側で管理し、未照合の記録を消さないでください。

### 履歴の読み方と中断後の確認

履歴の時刻はブラウザの現地時刻で表示します。「完了」は回答の確定を示します。「操作完了」は結果が確定した編集・コマンドの件数で、終了コードが非ゼロのテストも含みます。「未完了」には拒否や取消、失敗、結果不明の操作を含みます。実際の成功は詳細の出力・終了コードと「差分あり」の内容で確認します。変更のない正常な依頼にも回答は残ります。

`pending / archive` は差分回収または結果保存の確認が必要な状態です。未確定のパッチはダウンロードできません。自動でやり直さず、同じ設定と基準版で再起動し、履歴・操作ID・実行先を照合してください。SQLiteの排他が競合した場合は、元のサーバーの稼働状況を確認します。DBのコピーやバックアップは全ての利用プロセスが終了した後に行います。

ホストの強制停止後は、新しい依頼の前に専用ホストで次を確認します。

```bash
/usr/bin/docker ps -a --filter 'name=^/hargeness-' --format '{{.ID}} {{.Image}} {{.Status}} {{.Names}}'
find /tmp -maxdepth 1 -type d -user "$(id -un)" -name 'hargeness-*' -print
```

該当するコンテナがあれば `docker inspect --format '{{json .Mounts}}' コンテナID` で入力の場所を確認します。稼働中の別の依頼が使っていないこと、所有者、対象イメージ、作成時刻を照合してから、残存したものだけを個別に停止・回収します。名前の一致だけで一括削除しないでください。

## 5. 検証

```bash
npm run check
npx --no playwright install chromium --only-shell --with-deps
npm run test:browser
node tests/development.mjs --docker
node tests/container-stop.mjs
```

最後の2試験は上で設定した `HARGENESS_IMAGE` が必要です。Dockerのない開発機では `node tests/development.mjs` で編集・差分・再照会だけを確認できます。
