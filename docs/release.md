# npm 配布物の検証と公開手順

ルートは非公開のワークスペースです。ルートの version は GitHub Release の番号です。各 npm パッケージは独立のバージョンを持ちます。

## 更新対象を決める

0.x 系のパッチ更新では既存の利用者がそのまま更新できるようにします。公開 API、型、Tool の結果とエラー、イベントの順序、取消・上限の動作、保存データ、対応 Node.js と既存の依存先の対応範囲が対象です。既存の契約を壊さない機能追加も可能です。最低対応版の引き上げや破壊的変更にはマイナー更新を使います。公開済みバージョンの内容は変更できません。

次は独立した操作例です。最初にルートで `npm ci --ignore-scripts` を実行します。

```sh
npm run version:patch -- tool-weather --dry-run
npm run version:patch -- tool-weather
npm run version:patch -- tool-web-search tool-web-fetch
npm run version:minor -- provider-http --dependents
npm run version:patch -- --all
```

`--dependents` は直接・間接に参照するパッケージも同じ種別で更新します。複数回の操作は累積します。各コマンドはパッケージ定義とロックファイルを更新し、コミットやタグ作成はしません。1.0.0 への移行などには `version:major` も使えます。

更新対象の Core 依存は peerDependencies、その他の内部依存は原則 dependencies に置きます。従来の固定版はそのパッケージの更新時に範囲指定に移行します。`^0.2.3` は 0.2.3 以上、0.3.0 未満の安定版に対応します。既に対応する範囲は保ち、範囲外の依存先を同時更新するときは新しい系列を指定します。複数系列に対応する場合は実装と動作を確認し、例として `^0.2.3 || ^0.3.0` を手動で指定してロックファイルを更新します。新しい API が必要なら最低対応版も明示的に見直してください。範囲指定だけで実行時の互換性は保証されません。

旧版のアプリは固定した依存を npm から別途導入する場合があります。更新後に `npm ls @hagent/core` で確認してください。現行の配布物は全パッケージを同時に導入し、Core が一つだけ解決されることを検査します。

## 配布物を作成する

対象コミットの新しいチェックアウトで、Node.js 24.24.0 または 26.15.0 と npm 11 を使います。以前のビルドで残ったファイルが混入しないようにしてください。

```sh
npm ci --ignore-scripts
npm run release:check
npm run test:browser
```

release:check はビルド、回帰試験、個別導入、外部の型検査と実行試験を行います。同じアーカイブに対して npm publish をオフラインの dry-run で実行し、名前、バージョン、SHA-512 を照合します。実際の公開は行いません。ブラウザ試験には Chrome または Chromium が必要です。

成功時に表示された artifacts 配下のディレクトリには、検証済みの tgz と plan.json が入ります。plan.json は依存先を先に並べ、各ファイルの integrity を記録します。リリースに使う一組を選び、対象コミットとともに管理します。

## GitHub Actions で公開する

[公開ワークフロー](../.github/workflows/npm-publish.yml) は main の CI が成功したコミットだけを扱います。通常の push や PR で npm へ送信することはありません。Actions の npm release で main を選び、既定の check を実行すると、検証と配布物の保存だけを行います。

### 新規パッケージの仮登録と Trusted Publishing

初回から正式版を GitHub Actions で公開する場合は、先に名前を確保して発行元を登録します。実行者には `@hagent` のパッケージ作成権限と npm の二要素認証が必要です。GitHub への npm トークンの登録は不要です。

1. 新しいチェックアウトで検証した `plan.json` を使い、[登録対象](../scripts/npm-registration.mjs) に製品タグ、新しいパッケージ名、版、SHA-512 を指定します。この変更を含む main で配布物が変わっていないことを確認します。登録対象はリリースごとに明示します。
2. そのコミットのルートで次のコマンドを実行します。1 行目は公開情報の確認、2 行目は反映です。依存関係のインストールは不要です。Windows PowerShell では `npx.cmd` を使います。

```sh
npx --yes npm@11.21.3 run bootstrap:npm
npx --yes npm@11.21.3 run bootstrap:npm -- --apply
```

3. ログインや二要素認証は手元の対話端末で行います。出力をパイプやファイルへ転送しないでください。適用時は npm の出力形式を検査するため npm 11.21.3 を使用します。新しい名前については一時ディレクトリに作った package.json だけを `0.0.0-bootstrap.0`、タグ `bootstrap` でステージします。[npm が公開する仮の版](https://docs.npmjs.com/staged-publishing/) は `0.0.0-stage` です。コマンドは `oz-coden/Hagent` の `npm-publish.yml` へ直接公開の権限を設定し、再取得して照合します。既存の異なる発行元や別のステージがあれば停止します。中断時は状態を確認して同じコマンドを再実行できます。
4. **仮登録用のステージは承認せず、正式版の公開確認まで保留します。** [異なるバージョンは直接公開できます](https://docs.npmjs.com/cli/v11/commands/npm-stage/)。発行元の登録から 2 日以内に対象コミットの GitHub Release を公開し、confirm の成功を確認します。承認待ちに残った対象の `0.0.0-bootstrap.0`、タグ `bootstrap` だけを npm で Reject します。

仮の版から直接公開できるのは登録対象と製品タグ、名前、版、SHA-512 が一致する場合だけです。未登録の名前には直接公開しません。発行元の設定は手元のコマンドと公開時の npm 認証で確認します。

### 正式な配布物をステージして承認する場合

初回の正式版を npm でレビューしてから公開する方式です。同じ版のリリースで仮登録用の手順と併用しないでください。

新規登録と既存パッケージの更新を同時に扱えます。正式な GitHub Release を作る前に、対象の main で以下を実施します。stage は未公開の版すべてを依存順に登録します。公開済みの版は latest と SHA-512 が一致する場合に限りスキップします。承認が終わるまで対象コミットと配布内容を固定してください。

1. npm の hagent スコープに対する公開権限と二要素認証を確認します。npm で対象スコープに限定した短期の Granular Access Token を Read and write (stage only) で作成し、GitHub の Actions の Repository secret に NPM_STAGE_TOKEN として登録します。このトークンには dist-tag 変更などの権限もあるため、ログや Issue に貼らないでください。
2. Actions の npm release で main を選び、mode を stage にして実行します。resume は空欄にします。新規パッケージのステージング時には 0.0.0-stage が公開されます。対象バージョンの内容は承認まで公開されません。
3. npm の Staged Packages で名前、版、公開範囲、タグと配布物を確認し、二要素認証で承認します。個別に承認する場合は plan.json の依存順を守り、生成先の依存パッケージを利用できるようになってから @hagent/create を最後に承認します。終了後はトークンを失効させて Secret を削除します。
4. 途中で停止した場合は npm 側と plan.json の順序を照合し、先頭から連続して登録済みの分を確認してから、最初の未登録名（例 `@hagent/core`）を resume に指定します。応答が不明な送信は先に npm 側を確認してください。

承認後は npm への反映を確認し、同じコミットを正式リリースに指定します。この方式では実際に公開する版の承認を先に済ませます。

### 次回以降の自動公開を有効にする

初回の配布物を手動承認した場合は、次のバージョンを公開する直前に各パッケージの npm Settings で Trusted Publisher を追加します。仮登録で設定済みの発行元を追加し直す必要はありません。GitHub Actions を選び、所有者は `oz-coden`、リポジトリ名は `Hagent`、ファイル名は `npm-publish.yml`、Environment は空欄に設定します。直接公開（npm publish）を許可します。dist-tag の個別変更は不要です。追加パッケージも初回登録と設定が必要です。[新しい設定は2日以内に初回の公開を成功させる必要があります](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)。既に公開された版の照合だけでは有効化されません。

npm CLI で設定する場合は、ログインした端末で次のコマンドを各パッケージについて実行できます。既存設定は `npm trust list @hagent/core` で確認できます。

```sh
npm trust github @hagent/core --repo oz-coden/Hagent --file npm-publish.yml --allow-publish
```

### 正式版をリリースする

1. 対象パッケージを更新した後、ルートで一度だけ `npm version patch --no-git-tag-version` などを実行し、製品番号を進めます。差分をコミットして main の CI が成功するまで待ちます。
2. 対象コミットにルートの version と一致するタグ（例 `v0.1.2`）を付け、GitHub の Releases で正式版を公開します。タグの push だけでは起動しません。プレリリースと v0.1.0 は対象外です。
3. 全件を検査し、npm に同一の版が存在しないアーカイブだけが依存順に public、latest で自動公開されます。OIDC を使うため通常の公開用 npm トークンと npm 側での毎回の承認は不要です。リリース作成権限とワークフロー変更権限を管理してください。

各パッケージの公開コマンドが成功したら、レジストリへの反映を待たずに次を送信します。送信後に読み取り専用の confirm ジョブが全件のバージョン、latest、SHA-512 を照合し、npm から配布ファイルを取得して実データの SHA-512 も検証します。メタデータの反映後でも配布ファイルが 404 を返す場合は、未確認のパッケージだけを 20 秒間隔で最大 30 回再試行します。配布ファイルの内容が異なる場合は直ちに停止します。反映待ちで confirm だけが失敗した場合は、時間を置いて失敗したジョブだけを再実行してください。

公開はパッケージ単位です。途中で失敗しても公開済みの分は残ります。原因を解消して同じ実行を再試行すると、バージョン、latest と SHA-512 が一致する公開済みパッケージをスキップします。内容が異なる場合や latest が先に進んでいる場合は停止します。

公開処理自体の修正が必要な場合は、修正を main に統合した後、Actions の npm release で main を選び、mode を `resume` にして実行します。最新の正式リリースが main のバージョンと一致し、タグが main の履歴に含まれ、両方の CI が成功し、パッケージとルートの依存定義に差分がない場合に限り、タグのソースから配布物を再構築します。直前に送信したバージョンがレジストリに反映されてから再開してください。

[ステージングの仕様](https://docs.npmjs.com/staged-publishing/) · [Trusted Publishing の設定](https://docs.npmjs.com/trusted-publishers/)

## 互換性一覧

`npm run compatibility` は npm で公開された公式パッケージの安定版を取得し、`artifacts/pages/index.html` と `compatibility.json` を生成します。Node.js 24.24.0 と npm を使い、ネットワークに接続して実行してください。生成後は HTML 単体でも利用できます。

各 Core に対し、同じ Core で内部の依存条件を再帰的に満たす最新の安定版を選びます。固定依存で複数の Core を導入できる場合でも、単一の Core に揃えられない版は候補から外します。最新の Core 2 版については候補一式を一時環境に導入し、ロックファイルのバージョンと integrity を照合してから各パッケージの基本試験を実行します。過去の全組み合わせを実行するものではありません。

JSON の `schema` は形式番号、`generatedAt` は UTC の生成日時です。`rows[]` は Core の版ごとの結果です。`checked: true` は当該セットの検証成功を示し、それ以外は宣言のみです。`packages[].latest` は最新安定版、`match` は候補とその依存ツリーで、候補がない場合は null です。

GitHub Pages は GitHub Actions をソースに指定します。Compatibility ワークフローはサイト更新と npm release の成功時に一覧を再生成し、ブラウザ試験後に公開します。main から手動でも実行できます。
