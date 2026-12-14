# 製品仕様と基本設計

Hargeness は Node.js でエージェントを構成するためのライブラリ群です。導入単位は npm パッケージです。ホスト（利用アプリケーション）がインスタンスを組み合わせ、権限と設定を所有します。パッケージの import だけでは通信、プロセス起動、DB の作成は起こりません。

## 一回の実行

1. ホストは Provider、モデル、任意のシステム指示・履歴・Tool・制限・AbortSignal を Core の run に渡します。Interface は任意です。履歴は完了済みの会話を渡し、実行済みの呼び出しを再生しません。
2. Core は Provider に会話と Tool の定義だけを渡します。Provider は本文の差分を通知し、完結した応答を返します。呼び出し ID と返答の対応、署名などのプロトコル固有情報を保ちます。同じ会話の途中でモデルや Provider を変更する場合、履歴の変換・要約はホストが担います。
3. Core は一応答内の呼び出しをまとめて検査し、登録、引数、実行枠を確認します。各実行直前にホストが許可を判定できます。実行は配列順で、結果を会話に追加してから次の応答を求めます。Tool は表示可能な文字列を返します。コマンドの非ゼロ終了など修正可能な結果は文字列に含め、例外は Run を停止します。
4. 呼び出しのない回答で完了します。取消、上限、失敗は区別します。イベントは進捗観測用です。中断時に進行中の操作の結果は不明な場合があります。完了した副作用の取消や外部処理の停止は保証しません。自動再送はしません。

Core は実行中の状態だけを持ちます。回数は Run ごとにホストが指定し、時間は AbortSignal で制御します。Provider と Tool はシグナルに協調して停止する契約です。履歴、利用量、Tool の結果には機密情報が含まれ得ます。記録、表示、送信の範囲はホストが決めます。拡張は同じ TypeScript 契約を実装する通常のオブジェクトで、登録用の基盤や公式実装の特権はありません。

OpenAI Responses はホストの履歴で会話を継続します。Provider は `store: false` を指定し、[推論項目](https://developers.openai.com/api/docs/guides/reasoning)を含む確定出力を Reply の metadata に保持します。次の要求では各出力を元の順序で再送し、[関数の結果](https://developers.openai.com/api/docs/guides/function-calling)には対応する call_id を使います。個別のストリームイベントによる関数引数の断片は実行対象にしません。

## 構成と信頼境界

- 専用 VM の開発ホストは CLI または Web と Shell を選べます。Shell は実行ユーザーの権限で任意のコマンドを実行します。作業ディレクトリは開始位置です。ファイル編集、Git、依存導入、ビルド、テストも Shell を使います。専用 Workspace、固定コマンド表、Docker は要件に含めません。
- Discord Bot は Discord と必要な機能だけを選びます。一般利用者のコードには独立した Sandbox を用い、ホストの Shell へフォールバックしません。利用者ごとのルール、プロンプト、個別ゲームの Tool はアプリまたは第三者の管理です。通知は Interface とホストが担当します。
- Skill は指示と資料です。権限を追加せず、記載されたスクリプトを自動実行しません。モデル入力と同様、信頼できる内容かをホストが判断します。

## 開発計画

以下のパッケージ名にはすべて `@hargeness/` が付きます。Phase 2 以降は設計上の接続先です。

| Phase | 範囲と確認する動作 |
| --- | --- |
| 0 | 製品仕様、ホストとライブラリの責務、実行契約を定義する。 |
| 1 | core、provider-openai / openrouter / gemini、interface-cli、tool-shell、skills。直接呼び出しと CLI でモデルから Tool を経て回答に至る。provider-openai は Chat Completions と Responses を選択できる。provider-http は各社の通信処理の共有部分。 |
| 2 | interface-web で依頼・進捗・追加指示・成果物・取消・再接続。storage-sqlite は任意の永続化実装。accounting は Provider を包み、親子の利用枠、使用回数、使用量、原価、予算を管理。実行結果、使用量確定、原価確定は独立に記録。memory は長期記憶の管理と Tool を提供する。 |
| 3 | scheduler がタイマー、リマインダー、日時・定期実行、予約の変更・取消と再開を扱う。subagents は別設定の子 Run に同期・非同期で委譲し、並列実行、結果取得、取消に対応する。 |
| 4 | tool-web-search、tool-web-fetch、tool-weather と connector-mcp。外部 MCP サーバーの Tool を共通契約へ変換する。 |
| 5 | interface-discord、tool-sandbox。一般利用者のコードを隔離して実行できることを確認する。 |
| 6 | 利用アプリを組み立てて統合検証し、配布・公開する。 |

永続化導入時は現行形式の保存と再起動復旧を検証します。未知の形式や旧 DB は変換・上書き・削除せず拒否します。再開予約では論理タスク ID、確定済みの会話・作業位置、次の指示と期日を保存して Run と実行枠を終了します。例えば CI 起動後の予約を取得した新しい Run は、保存した CI ID の確認から始めます。結果不明の外部操作は照合が済むまで再試行しません。実際の請求額や外部処理の一度限りの実行は保証できません。

旧設計の参照先は [prototype/main](https://github.com/oz-coden/Hargeness/tree/prototype/main) と [prototype/phase-4](https://github.com/oz-coden/Hargeness/tree/prototype/phase-4) です。新 API と旧 API・DB に互換性はありません。
