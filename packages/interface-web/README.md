# @hagent/interface-web

Node.js ホストが提供するエージェントを、単一の信頼できる利用者がブラウザから操作します。ホストが会話ごとの履歴・タスクと実行中の AbortController を所有します。永続化、会計、Shell は任意です。

## npm からのインストール

Node.js 24.24 以降の 24 系または 26.15 以降の 26 系を使います。プロジェクトのルートで実行してください。

```sh
npm install @hagent/interface-web
```

次のコマンドで `function` と表示されれば、ES モジュールとして読み込めています。API キーや外部サービスへの接続は不要です。

```sh
node --input-type=module -e "import { serveWeb } from '@hagent/interface-web'; console.log(typeof serveWeb)"
```

## 使用例

```js
import { serveWeb } from "@hagent/interface-web";

const host = await serveWeb({
  agent({ publish }) {
    return {
      model: "offline",
      provider: {
        capabilities: { streaming: true, tools: false },
        async generate({ onText, messages }) {
          const text = messages.at(-1).text;
          onText(text);
          publish("message.txt", text);
          return { text };
        },
      },
    };
  },
  onError: console.error,
});
console.log(host.url); // 私用の端末でのみ表示
process.once("SIGINT", () => host.close());
```

- `serveWeb({agent, port?, store?, onError?})` は 127.0.0.1 で待ち受けます。既定は空きポートです。**起動リンクを知る人は全会話・成果物・設定された Tool を利用できます。** URL のフラグメントにある鍵をタブ内に保持し、API の Authorization ヘッダーに使用します。リンクの共有やログへの保存、外部公開は避けてください。VM 内なら同じ番号のローカルポートを SSH で転送し、発行された URL をそのまま開きます。
- `agent({conversationId, taskId, prompt, signal, publish})` はタスク開始時に同期で Core の実行設定を返します。履歴は自動で渡されます。設定の signal があればブラウザからの取消と合成します。設定の onEvent は同期観測用です。例外の詳細はホストの onError に渡します。観測関数からは例外を投げないでください。
- 画面から実行中に送ったテキストは同一タスクへの追加指示です。画像付きの依頼や API で follow を指定しない依頼は新しいタスクになります。同じ会話は順番に実行し、追加指示は正常完了した Run の履歴だけを引き継ぎます。取消・失敗・上限到達したタスクは依頼、観測済みの Tool 結果、成果物とともに画面に残ります。復元時も最終回答のない依頼はモデルに渡しません。別の会話は並行して進みます。取消は指定タスクだけに適用します。待機中の別の依頼は個別に取り消してください。既に発生した副作用は残り得ます。
- 本文は差分で表示し、完了時に最終回答を反映します。Tool 名・結果も表示します。履歴の Provider 固有情報や使用量は画面に送信しません。モデル出力や Tool 結果自体に含まれる秘密は除去しません。
- 実行中のホストコードから `publish("report.txt", text)` または `publish(name, uint8Array)` を呼ぶと、その時点の内容をコピーします。ファイル名にパスは指定できません。ブラウザは成果物 ID で内容を取得します。プレビューは UTF-8 テキスト用です。取得物を実行する前に内容を確認してください。
- タブを閉じても処理は続きます。同じリンクから会話を選び直せます。通信断時には表示用の状態を再取得します。送信に対する返答が途切れた場合は、会話を確認してから再送してください。
- `store` に `Map<string, Conversation>` または SQLite の `db.table<Conversation>("conversations")` を指定できます。受付・状態変更・モデル要求開始・Tool 開始/終了・成果物追加・終了時に会話を保存します。途中のストリームは直近の保存以降失われ得ます。再起動時に実行中・取消中・待機中のタスクは中断として扱い、再実行しません。新しいリンクを使用してください。
- 実行中にモデル要求や Tool の進捗の保存で例外が起きると、その Run は失敗します。失敗状態を最後に保存できれば、次の待機タスクに進みます。実行開始または終了状態を保存できない場合は、ホスト全体で新規受付と待機タスクの開始を止めます。別の会話で既に動いている Run は継続します。保存先を復旧し、再起動前後に実際の作業結果を確認してください。
- 終了時は `await host.close()` で受付を停止し、実行中の処理に取消を通知して終了を待ってから DB を閉じます。Provider と Tool は signal に応答する必要があります。

一時チャットは会話ストアに書き込まず、同じホストの稼働中は再接続できます。終了ボタンで破棄します。ホストの agent には temporary が渡ります。システム指示への記憶注入もホスト側で停止してください。許可する Tool 名を temporaryTools に指定します。既定は空です。外部サービスの保存や Tool による副作用は別途管理してください。

turnLimits から maxResumes、maxRequests、maxCalls、deadline を返すと論理タスク単位の上限を指定できます。自律再開の既定は0回です。再開待ちだけが復旧対象で、再開時に agent が受け取る resumeData は予約の追加データです。

一時チャットでも turnLimits の maxRequests、maxCalls、deadline を適用します。自律再開は無効です。
