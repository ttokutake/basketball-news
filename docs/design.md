# RSS Feed Reader 設計

利用者から見た動作は [仕様](spec.md) を参照してください。

## 読み込みと中継

- `src/FeedManager.tsx` で購読先を編集し、`src/subscriptions.ts` で登録時は1件ずつ、一覧では同時3件まで取得します。`server/news-page.ts` がブラウザで原文URLの重複を除き、公開日時と記事IDで並べて20件ずつ表示します。
- 毎回、資格情報や参照元なしで直接GETします。CORS拒否などブラウザの通信エラー時だけ中継を1回試します。オフラインと判明した場合、明示的なタイムアウト、読めたHTTPエラー、リダイレクト、形式不正は中継しません。CORSで隠れたステータスは判別できず、中継先でも拒否されたら終了します。
- `src/feed.ts` は直接・中継共通です。HTTPSの標準ポートと公開用ドメイン名、1024文字以内のURLに限り、IPリテラル、ローカル名、資格情報を拒否します。クエリは `feed` または `format` に rss / rss2 / atom / xml を指定する場合だけ許可します。パスに含まれる秘密は検出できません。個人購読が許可された公開フィードだけを使います。
- 上流の取得は8秒、展開後1 MiBまで。HTTP 200のUTF-8 XMLに限り、DTDを拒否しRSS・Atomの見出しとHTTPS記事リンクを確認します。MIMEが `application/rdf+xml` でも実体がRSS・Atomのときだけ受け付けます。最大50件を読み、直接取得と中継で同じ処理を使い、フィード内の本文を最大8,000文字のテキストにします。本文がない場合やテキストに変換して空になる場合は概要を使います。記事ページや画像は中継しません。
- `server/sources.ts` と `server/rss.ts` は国内4配信の既存記事IDとカテゴリの互換用です。キングの総合RSSは対象カテゴリがなくても有効な記事があれば登録できます。CBS Sports NBAは直接取得専用で、従来のIDと英語指定を維持します。

## 中継APIの境界

- `server/worker.ts` は `POST /api/feed` だけを受け取り、Originの完全一致、`Sec-Fetch-Site: same-origin`、`X-RSS-Relay: 1`、`application/json` と、feed だけを持つ2 KiB以内のJSONを要求します。OPTIONSを拒否し、CORS許可ヘッダーを返しません。応答は `private, no-store`、同一オリジン限定のCORP、nosniff、サンドボックスCSPを付けます。
- これらのヘッダーはブラウザ以外では偽装できます。サーバーでも宛先と応答を検証し、入力された公開フィード1件にだけGETします。利用者のヘッダーを転送せず、リダイレクトは追いません。応答は整形済みのJSONまたは本文なしのエラーです。購読先をリクエストURLやアプリログに記録しません。
- [Workersのfetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/) が接続時に私設IPやループバック、リンクローカル宛などを拒否します。`global_fetch_strictly_public` で同一ゾーンの公開ルートを通します。ブラウザの直接取得ではDNSの解決先は固定できません。ローカルではループバックからのみ受け、`server/local-upstream.ts` がIPv4の全回答を検査し、検査済みのアドレスにHTTPS接続を固定します。
- [Workersのレート制限](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)は各拠点で毎分、同一IPで60件、全体で120件を目安に上流取得前に判定します。20件の登録・再読み込み・再試行を想定しています。共有IPでは枠を共有し、上流の失敗も数えます。拠点ごとの概算で、全世界の厳密な上限ではありません。本番とプレビューのカウンターは別です。
- 同時に処理するのは実行インスタンスごとに6件までです。超過時は429を返し、IPや制限機能が利用できない場合も中継しません。ローカルはプロセスごとに直近60秒で60件までです。[Freeの上限](https://developers.cloudflare.com/workers/platform/limits/)も適用されます。プレビューURLとWorkerのログ保存は無効です。

## 保存形式

購読先のURLと名前は localStorage の `rss-feed-reader:subscriptions:v1` に保存します。前回の先頭記事は `rss-feed-reader:list-head` に保存します。それぞれ新しいキーがない場合のみ、同じブラウザ・同じオリジンの旧キー `basketball-news:subscriptions:v1` と `basketball-news:list-head` を読みます。以後の保存は新しいキーを使います。未設定時は購読0件とし、フィードを取得しません。全件削除後も旧購読は復活しません。購読変更後のキャッシュは購読URLの組み合わせごとに区別します。

一覧と取得済みの記事は購読先とページごとに `sessionStorage` に保存します。データには取得日時を付け、キーに保存形式のバージョンを含めます。同じキーの並行リクエストは共有します。ストレージへの書き込みに失敗しても取得したデータは表示できます。一部の配信元が失敗した一覧はキャッシュを書き換えません。

画像はフィード中のメディア要素、画像エンクロージャ、本文や概要の img からURLのみを取り出します。配信元と異なるCDNでも、公開用ドメイン名のHTTPS画像を許可します。標準ポート、資格情報なし、最大2,048文字とし、IPリテラルやローカル名は拒否します。

ブラウザが表示時に参照元なしで直接読み込むため、画像配信先には閲覧者のIPアドレスが伝わり、ブラウザの設定によってはCookieも送信されます。URL検査は最初の宛先に限られ、DNSの解決先、転送先、画像の転送量はアプリでは制限できません。

## 検証と運用

| 層   | コマンド                | 主な対象                                                           |
| ---- | ----------------------- | ------------------------------------------------------------------ |
| 単体 | `pnpm test:unit`        | RSS正規化、画像URL、記事の並び順とページ境界、セッションキャッシュ |
| 結合 | `pnpm test:integration` | フィード検証とWorkerのAPI                                          |
| E2E  | `pnpm test:e2e`         | スマホ幅320pxでの記事表示、ページ送り、画像の遅延取得と代替表示    |

単体・結合テストは対象コードの近く、ブラウザE2Eは `e2e/` に置きます。単体・結合テストをまとめて実行するには `pnpm test`、カバレッジを確認するには `pnpm test:coverage` を使います。キャッシュとRSS正規化の文・分岐・関数・行が80%を下回るとCIが失敗します。

ローカルのE2Eは `pnpm build` と `pnpm exec playwright install chromium` のあとに実行します。E2Eでは `127.0.0.1:4189` のプレビューに対するAPIリクエストにPlaywrightが固定データを返すため、外部フィードの更新や稼働状況に左右されません。ポートが使用中なら `RSS_FEED_READER_TEST_PORT` を設定します。

GitHub Actionsの `verify` は整形・lint、未使用ファイルの検出（`pnpm check:files`）、型チェック、単体・結合テストとカバレッジ、ビルド、Chromium E2Eをまとめます。PRではDependency Reviewも実行し、新たに追加・更新した依存の既知の脆弱性がHigh以上なら失敗します。CodeQLはTypeScript・JavaScriptとGitHub Actionsを解析します。依存はRenovateで更新し、通常の新規公開版にはpnpmでも3日の待機ルールを適用します。

`main` へのPRには、必須チェック `verify` に加えて [CodeQL merge protection](https://github.com/ttokutake/rss-feed-reader/rules/29561048) が適用されます。CodeQLの解析ジョブが成功しても、PRの変更で下記のしきい値に該当するアラートが検出されるとマージできません。解析中や結果が届いていない場合もマージは保留されます。

設定を再現するには、リポジトリの **Settings → Rules → Rulesets** でブランチルールセットを作成し、対象を `main`、Enforcement status を **Active** にします。**Require code scanning results** で **CodeQL** を選び、**Security alerts** を **High or higher**、**Alerts** を **Errors** に設定して保存します。

## 本番配信

[CI](../.github/workflows/ci.yml) の publish は、保護された main への push の初回実行に限り、verify と同じ SHA の CodeQL 成功を待って直列で配信します。E2E 成功後に同じ実行から受け取った `dist/`、Wrangler の dry-run で生成した `worker/worker.js`、`wrangler.jsonc` を使い、Worker を再バンドルしません。main の更新や Cloudflare 側での同一コミットのビルドを検出した場合は停止します。

配信結果が不明な場合は再送せず、Cloudflare の Deployments でバージョンのメッセージと main SHA を照合します。復旧時は main の更新を止め、配信終了後に [Rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) で直前の正常版に戻します。登録画面と中継APIの応答、記事表示を確認します。
