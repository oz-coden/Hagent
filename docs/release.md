# npm 配布物の検証と公開手順

ルートは非公開のワークスペースです。公式パッケージは同じバージョンで配布し、内部依存はそのバージョンに固定します。

## 配布物を作成する

対象コミットの新しいチェックアウトで、Node.js 24.24.0 または 26.15.0 と npm 11 を使います。以前のビルドで残ったファイルが混入しないようにしてください。

```sh
npm ci --ignore-scripts
npm run release:check
npm run test:browser
```

release:check はビルド、回帰試験、個別導入、外部の型検査と実行試験を行います。同じアーカイブに対して npm publish をオフラインの dry-run で実行し、名前、バージョン、SHA-512 を照合します。実際の公開は行いません。ブラウザ試験には Chrome または Chromium が必要です。

成功時に表示された artifacts 配下のディレクトリには、検証済みの tgz と plan.json が入ります。plan.json は依存先を先に並べ、各ファイルの integrity を記録します。リリースに使う一組を選び、対象コミットとともに管理します。

## 公開時の確認

1. 対象コミットと CI の結果を照合します。公開用アカウントの認証、@hagent の公開権限と各パッケージの既存バージョンを確認します。匿名での 404 や dry-run の成功だけでは権限を確認できません。
2. 公開を決定したら、選んだディレクトリで plan.json の順に進めます。ファイルの SHA-512 を照合し、下記の FILE には対象の tgz ファイル名を指定します。再ビルドは不要です。
3. 各パッケージの公開後に NAME と VERSION を対象の値に置き換えて dist.integrity を照合し、一致を確認してから次へ進みます。

```sh
npm publish "./$FILE" --ignore-scripts --access public --tag latest --registry=https://registry.npmjs.org/
npm view "$NAME@$VERSION" dist.integrity --registry=https://registry.npmjs.org/
```

部分的に失敗した場合は停止し、レジストリ上の同一バージョンの integrity が一致したものだけをスキップします。不一致の場合は公開を再開せず、原因とバージョンの変更範囲を確認します。全件完了後は空のプロジェクトからレジストリ経由で導入と実行を確認します。
