# バスケニュース 設計

利用者から見た動作は [仕様](spec.md) を参照してください。

## コードの責務

| コード                                   | 責務                                                                                                            |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `src/main.tsx`                           | 一覧と記事を表示する。画面内に入った画像と、一覧末尾に到達したときの次ページを読み込む                          |
| `src/cache.ts`、`src/rss-content.ts`     | キャッシュを取得・更新する。RSSのHTMLは画面に挿入せず、本文を段落のテキストに変換する                           |
| `server/rss.ts`、`server/news-page.ts`   | RSSを正規化し、配信元・日時・記事URLを確認する。URLの重複を除いて並べ、公開日時と記事IDを使ったカーソルで区切る |
| `server/rss-api.ts`、`server/sources.ts` | ローカルとCloudflare Accessで保護したホスト版の実RSSから一覧と記事の本文・画像を返す                            |
| `server/worker.ts`                       | WorkerからRSSのAPIを呼び出す                                                                                    |

画面は同じオリジンの `GET /api/news`、`GET /api/news?after=…`、`GET /api/articles/:id` を使います。次ページは現在の末尾より古い項目を返します。同時刻の記事は記事IDで順序を決めます。

## 保存形式

一覧はAPIのURLごと、本文は記事IDごとに `sessionStorage` に保存します。データには取得日時を付け、キーに保存形式のバージョンを含めます。同じキーの並行リクエストは共有します。ストレージへの書き込みに失敗しても取得したデータは表示できます。一部の配信元が失敗した一覧はキャッシュを書き換えません。

画像はURLのみを保存します。一覧では画面内に入ったときにブラウザが取得し、記事画面ではRSSで確認できる範囲で大きい画像を優先します。

## 配信元

| リーグ  | 利用する配信元                                           |
| ------- | -------------------------------------------------------- |
| NBA     | バスケットボールキング、バスケット・カウント、CBS Sports |
| Bリーグ | バスケットボールキング、バスケット・カウント             |

開発とプレビューのサーバーはループバックで起動し、RSSのAPIもループバックからのリクエストに限定します。ローカルの記事画面はフィードの本文または抜粋を使います。記事ページへのアクセスが必要な場合は利用者が原文リンクを開きます。

Cloudflare上でも同じRSSから見出し・本文または抜粋・画像を取得します。プレビューURLは無効です。画面とAPIは本人のみを許可するCloudflare Accessで保護し、一覧と本文のHTTPレスポンスには private, no-store を指定します。

Cloudflare AccessのWorker単位の「All traffic」で画面とAPIを一括保護します。URLを有効にする前に、メールアドレス1件だけを許可するか、Cloudflareアカウントのメンバーが本人1人だけであることを確認します。URLを有効にしたら、未ログインで画面とAPIが認証を求めることを確認します。

## 検証と運用

| 層   | コマンド                | 主な対象                                                           |
| ---- | ----------------------- | ------------------------------------------------------------------ |
| 単体 | `pnpm test:unit`        | RSS正規化、画像URL、記事の並び順とページ境界、セッションキャッシュ |
| 結合 | `pnpm test:integration` | ローカル実RSSとWorkerのAPI                                         |
| E2E  | `pnpm test:e2e`         | スマホ幅320pxでの記事表示、追加取得、画像の遅延取得と代替画像      |

単体・結合テストは対象コードの近く、ブラウザE2Eは `e2e/` に置きます。単体・結合テストをまとめて実行するには `pnpm test`、カバレッジを確認するには `pnpm test:coverage` を使います。キャッシュとRSS正規化の文・分岐・関数・行が80%を下回るとCIが失敗します。

ローカルのE2Eは `pnpm build` と `pnpm exec playwright install chromium` のあとに実行します。E2Eでは `127.0.0.1:4189` のプレビューに対するAPIリクエストにPlaywrightが固定データを返すため、外部フィードの更新や稼働状況に左右されません。ポートが使用中なら `BASKETBALL_TEST_PORT` を設定します。

Cloudflareの実設定を読み取らずに管理用コードを確認するには、`node --test infra/workers-builds/check-workers-builds.test.mjs` と `node --test infra/access/audit.test.mjs` を実行します。どちらもモック応答を使うため、トークンは不要です。

GitHub Actionsの `verify` は整形・lint、未使用ファイルの検出（`pnpm check:files`）、型チェック、単体・結合テストとカバレッジ、ビルド、Chromium E2Eをまとめます。PRではDependency Reviewも実行し、新たに追加・更新した依存の既知の脆弱性がHigh以上なら失敗します。CodeQLはTypeScript・JavaScriptとGitHub Actionsを解析します。依存はRenovateで更新し、通常の新規公開版にはpnpmでも3日の待機ルールを適用します。

`main` へのPRには、必須チェック `verify` に加えて [CodeQL merge protection](https://github.com/ttokutake/basketball-news/rules/29561048) が適用されます。CodeQLの解析ジョブが成功しても、PRの変更で下記のしきい値に該当するアラートが検出されるとマージできません。解析中や結果が届いていない場合もマージは保留されます。

設定を再現するには、リポジトリの **Settings → Rules → Rulesets** でブランチルールセットを作成し、対象を `main`、Enforcement status を **Active** にします。**Require code scanning results** で **CodeQL** を選び、**Security alerts** を **High or higher**、**Alerts** を **Errors** に設定して保存します。

## GitHub Actionsからの直接配信に切り替える手順

リポジトリ変数 `BASKETBALL_DIRECT_DEPLOY` が未設定なら Workers Builds で配信します。`enabled` にすると、Builds 固有の設定照合・反映を止め、保護された main への push の初回実行でのみ直接配信します。変数だけでは Cloudflare の自動ビルドは止まりません。

[CI](../.github/workflows/ci.yml) で作成した `dist/`、Wrangler の dry-run で生成した `worker/worker.js`、`wrangler.jsonc` を E2E 成功後に同じ実行の publish に渡します。publish は verify と同じ SHA の CodeQL 成功を待ち、旧ビルドの検出時、main の更新時、再実行時は配信しません。配信は直列で、Worker を再バンドルしません。

1. main の更新を止め、切替 PR の必須チェックと旧ビルドの完了を確認します。現行 Worker のバージョン ID、Builds の接続・設定と資格情報の復元手段を控えます。復元できなければ切断しません。
2. Cloudflare の[アカウント所有トークン](https://developers.cloudflare.com/workers/authorization/)を作成します。対象は Individual Workers の `basketball-news` のみ、権限は Editor です。main 限定の GitHub Environment `cloudflare-production` に Secret `CLOUDFLARE_DEPLOY_TOKEN` として登録し、既存のリポジトリ変数 `CLOUDFLARE_ACCOUNT_ID` を使います。配信に Access や Builds の権限は不要です。
3. 対象 Worker の Settings → Builds で [Disconnect](https://developers.cloudflare.com/workers/ci-cd/builds/#disconnecting-builds) を確認後、変数を `enabled` にして検査済みの PR をマージします。配信履歴のメッセージと main SHA、未認証の画面・API の Access 転送、ログイン後のニュース一覧と記事を確認します。
4. 次の整理 PR で旧 Builds 部分だけを撤去し、再度配信と照合を確認します。必須の `Workers Builds / production drift` は切替後も [Access](../infra/access/README.md) の PR 照合を報告するため解除しません。main での Access の計画・バックアップ・反映・読み戻しと共有ポリシーを維持します。`CLOUDFLARE_READ_TOKEN` と `CLOUDFLARE_WRITE_TOKEN` は Access と Worker 確認にも使います。後日権限を整理する際は Builds 分だけを対象にします。
5. 失敗や結果不明時は main の更新を止め、配信履歴を確認します。再送せず、処理終了後に変数を解除し、必要なら [Deployments → Rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) で控えた版に戻します。旧方式の再開には Builds の再接続と設定復元が必要です。再接続時の自動ビルドに注意し、直接配信と重ならないことと両方の照合成功を確認してから更新を再開します。
