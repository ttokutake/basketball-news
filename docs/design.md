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

## 追加フィードと中継の範囲

- `src/FeedManager.tsx` が購読を編集し、`src/subscriptions.ts` が端末内の一覧を組み立てます。おすすめ5配信は従来のAPIを利用します。購読変更後は `/api/news?sources=…` に登録済みの配信IDだけを渡し、最大300件を他の見出しと合わせてURLで重複を除き、20件ずつ表示します。
- 一般のフィードはブラウザから資格情報・参照元なしで直接GETします。同時取得は3件までです。登録時は1件ずつ確認し、通信やCORSで応答を取得できなくても入力URLをサーバーに送りません。
- `src/feed.ts` でHTTPSの標準ポート、公開用ドメイン名、1024文字以内のURLに限定します。IPリテラル、ローカル用の名前、資格情報、リダイレクトを拒否します。クエリは `feed` または `format` で rss / rss2 / atom / xml を指定する場合だけ許可します。秘密を含むパスは判別できないので入力禁止です。
- 8秒、展開後1 MiBまでのUTF-8のXML系レスポンスを対象に、DTDを拒否し、RSSのchannelまたはAtomのfeedから最大50件を読みます。見出し、リンク、配信元、日時、言語と識別用の情報だけを取り出します。見出しはテキストで描画します。
- Workerの取得先は `server/sources.ts` の5配信に固定します。URLを指定するAPIはありません。記事IDは配信元に照合し、フィード本体にある記事だけを返します。利用者のヘッダーを転送せず、リダイレクトを追いません。リクエストURLの上限は8192文字、配信ごとに8秒・2 MiBまでです。
- Workerの実行インスタンスごとに、同時6件・直近60秒間で30件までの上流取得に制限します。失敗も数え、超過時は429を返します。[Workersのfetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/) は私設IP等に解決される接続を拒否します。ブラウザではDNSの解決先を固定できません。
- インスタンス間の合算はできず、[Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) でも拠点ごとの概算です。公開前に[Freeの上限](https://developers.cloudflare.com/workers/platform/limits/)、配信元への負荷、本文・画像の利用条件を別途確認します。

## 保存形式

購読先のURLと名前は localStorage の `basketball-news:subscriptions:v1` に保存します。未設定時はおすすめ5配信を使います。前回先頭のキーと従来のキャッシュ形式は維持し、購読変更後のキャッシュは購読URLの組み合わせごとに区別します。

一覧はAPIのURLごと、本文は記事IDごとに `sessionStorage` に保存します。データには取得日時を付け、キーに保存形式のバージョンを含めます。同じキーの並行リクエストは共有します。ストレージへの書き込みに失敗しても取得したデータは表示できます。一部の配信元が失敗した一覧はキャッシュを書き換えません。

画像はURLのみを保存します。一覧では画面内に入ったときにブラウザが取得し、記事画面ではRSSで確認できる範囲で大きい画像を優先します。

## おすすめの配信元

| リーグ  | 利用する配信元                                           |
| ------- | -------------------------------------------------------- |
| NBA     | バスケットボールキング、バスケット・カウント、CBS Sports |
| Bリーグ | バスケットボールキング、バスケット・カウント             |

開発とプレビューのサーバーはループバックで起動し、RSSのAPIもループバックからのリクエストに限定します。ローカルの記事画面はフィードの本文または抜粋を使います。記事ページへのアクセスが必要な場合は利用者が原文リンクを開きます。

Cloudflare上でも同じRSSから見出し・本文または抜粋・画像を取得します。プレビューURLは無効です。画面とAPIはCloudflare Accessで保護し、一覧と本文のHTTPレスポンスには private, no-store を指定します。

Cloudflare AccessのWorker単位の「All traffic」で画面とAPIを一括保護します。利用者の条件は[Accessの運用手順](../infra/access/README.md)に従い、共有ポリシーを使う他のアプリへの影響も確認します。URLを有効にしたら、未ログインで画面とAPIが認証を求めることを確認します。

## 検証と運用

| 層   | コマンド                | 主な対象                                                           |
| ---- | ----------------------- | ------------------------------------------------------------------ |
| 単体 | `pnpm test:unit`        | RSS正規化、画像URL、記事の並び順とページ境界、セッションキャッシュ |
| 結合 | `pnpm test:integration` | ローカル実RSSとWorkerのAPI                                         |
| E2E  | `pnpm test:e2e`         | スマホ幅320pxでの記事表示、追加取得、画像の遅延取得と代替画像      |

単体・結合テストは対象コードの近く、ブラウザE2Eは `e2e/` に置きます。単体・結合テストをまとめて実行するには `pnpm test`、カバレッジを確認するには `pnpm test:coverage` を使います。キャッシュとRSS正規化の文・分岐・関数・行が80%を下回るとCIが失敗します。

ローカルのE2Eは `pnpm build` と `pnpm exec playwright install chromium` のあとに実行します。E2Eでは `127.0.0.1:4189` のプレビューに対するAPIリクエストにPlaywrightが固定データを返すため、外部フィードの更新や稼働状況に左右されません。ポートが使用中なら `BASKETBALL_TEST_PORT` を設定します。

Access の管理コードは `node --test infra/access/audit.test.mjs` で確認します。モック応答を使うため、トークンは不要です。

GitHub Actionsの `verify` は整形・lint、未使用ファイルの検出（`pnpm check:files`）、型チェック、単体・結合テストとカバレッジ、ビルド、Chromium E2Eをまとめます。PRではDependency Reviewも実行し、新たに追加・更新した依存の既知の脆弱性がHigh以上なら失敗します。CodeQLはTypeScript・JavaScriptとGitHub Actionsを解析します。依存はRenovateで更新し、通常の新規公開版にはpnpmでも3日の待機ルールを適用します。

`main` へのPRには、必須チェック `verify` に加えて [CodeQL merge protection](https://github.com/ttokutake/basketball-news/rules/29561048) が適用されます。CodeQLの解析ジョブが成功しても、PRの変更で下記のしきい値に該当するアラートが検出されるとマージできません。解析中や結果が届いていない場合もマージは保留されます。

設定を再現するには、リポジトリの **Settings → Rules → Rulesets** でブランチルールセットを作成し、対象を `main`、Enforcement status を **Active** にします。**Require code scanning results** で **CodeQL** を選び、**Security alerts** を **High or higher**、**Alerts** を **Errors** に設定して保存します。

## 本番配信と Access の照合

[CI](../.github/workflows/ci.yml) の publish は、保護された main への push の初回実行に限り、verify と同じ SHA の CodeQL 成功を待って直列で配信します。E2E 成功後に同じ実行から受け取った `dist/`、Wrangler の dry-run で生成した `worker/worker.js`、`wrangler.jsonc` を使い、Worker を再バンドルしません。main の更新や Cloudflare 側での同一コミットのビルドを検出した場合は停止します。

配信結果が不明な場合は再送せず、Cloudflare の Deployments でバージョンのメッセージと main SHA を照合します。復旧時は main の更新を止め、配信終了後に [Rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) で直前の正常版に戻します。未認証時の画面・API の Access 転送とログイン後の記事表示を確認します。

必須チェック `Workers Builds / production drift` は [Access の照合](../.github/workflows/access-drift.yml) に使う既存の名前です。保護された main のコードで本番・main・PR の宣言を比較します。[main の反映](../.github/workflows/access-apply.yml) では変更が必要な場合だけ、元の設定を暗号化して保存し、反映後に読み戻します。共有ポリシーの影響範囲と復元方法は [Access 運用](../infra/access/README.md) を参照してください。
