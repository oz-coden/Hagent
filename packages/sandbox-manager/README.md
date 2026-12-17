# @hagent/sandbox-manager

Linux 上で要求ごとに一時的な systemd ユニットを作り、Bubblewrap 内で公式 QuickJS Worker を起動します。実行権限はホストが管理します。Worker の起動に失敗しても別の環境には再送しません。

## npm から隔離環境を検査する

下記の Linux 環境要件を確認し、信頼できる固定ディレクトリで実行します。Worker と実行枠の管理ライブラリは依存関係として導入されます。

```sh
npm install @hagent/sandbox-manager
npm exec -- hagent-sandbox verify
```

`verify` は一時ユニットで検査します。サービスを登録して自動起動する場合だけ、同じ場所で `npm exec -- hagent-sandbox setup` を実行します。インストール先の node_modules はサービスの稼働中も必要です。

## リポジトリからのセットアップ

信頼できる固定の配置先で、利用する非 root ユーザーとして実行してください。Node.js 24.24 以降の 24 系または 26.15 以降の 26 系、npm、systemd 254 以降のユーザーセッション、cgroup v2 の memory・swap・cpu・pids 制御、非特権ユーザー名前空間、/usr/bin/bwrap（--disable-userns 対応）が必要です。OS パッケージの導入やシステムの設定変更は行いません。

```sh
npm run sandbox:setup
```

必要な場合は npm ci --ignore-scripts を実行し、ビルド後に隔離実行、名前空間の分離、異常終了時の cgroup 回収を検査します。成功時はユーザーの systemd 設定に hagent-sandbox.service を作成し、自動起動を有効にして接続試験を行います。既存の異なるユニットは上書きしません。登録先は XDG_CONFIG_HOME 配下の systemd/user で、既定は ~/.config/systemd/user です。サービスは現在の Node.js とビルド先の絶対パスを使用します。移動・削除前に停止してください。

```sh
npm run sandbox:verify
systemctl --user status hagent-sandbox.service
node examples/check-sandbox.mjs "$XDG_RUNTIME_DIR/hagent-sandbox/manager.sock"
systemctl --user disable --now hagent-sandbox.service
```

verify は一時ユニットを使う独立の検査です。ユーザーサービスを削除する場合は停止後に生成されたユニットだけを取り除き、systemctl --user daemon-reload を実行します。実行中の構成を更新した場合は使用中のタスクを照合したうえでサービスを再起動してください。

## ホスト側での構成

```js
import { serveSandbox } from "@hagent/sandbox-manager";

const service = await serveSandbox(socketPath, {
  concurrent: 2, maxQueue: 4, waitMs: 1000,
  limits: { cpuMs: 3000, calls: 12 },
  linux: { cpuPercent: 100, memoryBytes: 268435456, tasks: 32 }
});
// 終了時に await service.close() を呼びます。
```

ソケットの親はユーザー所有の非公開ディレクトリにします。既定は同時 1 件、待機なし。admission に @hagent/limits のインスタンスを渡し、request(program) で適用する枠と待機方針を指定できます。manager は利用者の本人確認を行いません。利用者や Scope ごとの制限と権限確認はクライアント側のホストでも実施してください。

通常の実時間上限は 10 秒、Program は 170 秒です。待機と起動を含めてクライアント側の期限も調整してください。切断や期限切れ時は対象ユニットの停止を要求します。ホスト独自の launch は信頼できる隔離実装だけを指定してください。テスト用の子プロセス起動方法は本番には使えません。

## 検証範囲

npm test は一時ディレクトリに Worker と依存先を配置して合成入力で検証します。Unix ソケットを作成できない環境ではテスト専用のループバック接続を使います。systemd と Bubblewrap を含む実機検証は sandbox:verify で実行します。名前空間や cgroup の利用が禁止されている場合は導入できません。保護設定を緩和せず、対応する専用ホストを用意してください。
