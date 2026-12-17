# Cloudflare Access の読み取り照合

**本番で11項目の基準値比較が成功済み。** [初回の比較結果](https://github.com/ttokutake/basketball-news/actions/runs/49552922034)は設定値の照合で、実際のGoogleログインや定期実行の確認ではない。 [空の形式見本](expected.example.json)は実測値を含まない。実値は管理者が非公開で決める。対象はアカウント配下の専用 self_hosted アプリと、それだけが使用する再利用可能なポリシー各1件。設定変更・同期・永続化は行わない。現在の構成が合わなければ照合を止め、実装の対応範囲を再検討する。照合のために保護を緩めない。

## 初回準備と設定変更時の確認

1. 管理者が Zero Trust で対象アカウント、アプリ、実際の hostname と path、Worker との対応、全経路と例外を照合する。親・子パス、ワイルドカード、別ホストや別ゾーン、プレビュー URL、共有ルール、別の認証経路、サービス用例外、組織の設定も調べる。対象外への迂回がないこと、専用の Allow 1件、Include は本人メール完全一致のみ、Require は同じ Google IdP のログイン方法1件のみ、Exclude はなしを確認する。アカウント全体を閲覧できない場合は中止。
2. 下記の Google IdP の種類、有効性、Test 成功、対象アプリで唯一許可された ID を初回と変更時に確認する。本人がアプリとポリシーの ID・名称、優先順位、セッション、有効範囲を意図した設定と照らし合わせ、確認した内容を期待値として記録する。現状を無条件にコピーしない。
3. GitHub の Settings → Environments で **cloudflare-access-read** を用意。Selected branches and tags で branch の main だけを許可し、タグ・PR は許可しない。main 自体を保護し、下記の単独運用向け制限を適用する。保護できない場合は登録・実行しない。`ACCESS_ACCOUNT_ID` と `ACCESS_SCOPE_JSON` を Environment Variables に登録し、トークン、本人メール、`ACCESS_EXPECTED_JSON` は Environment Secrets に限定する。#17 の cloudflare-builds-read / CLOUDFLARE_BUILDS_READ_TOKEN と分離する。

| Environment の種類 | 名前                         | 登録内容                                                                                                                                                                                                                                                     |
| ------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Variable           | ACCESS_ACCOUNT_ID            | 対象の32桁の小文字16進 ID                                                                                                                                                                                                                                    |
| Variable           | ACCESS_SCOPE_JSON            | scope 専用。本人が対象を確認した hostname、path、app_name の3キーだけを持つ JSON。ルートなら path は /                                                                                                                                                       |
| Secret             | ACCESS_EXPECTED_JSON         | compare 専用。見本と同じキーだけを持つ非公開 JSON。アプリ・再利用ポリシー・Google IdP は UUID。auto_redirect は真偽値、precedence は非負整数、session_duration は API 表記の文字列                                                                           |
| Secret             | ACCESS_OWNER_EMAIL           | 許可する本人のアドレス1件。完全一致                                                                                                                                                                                                                          |
| Secret             | CLOUDFLARE_ACCESS_READ_TOKEN | [権限表](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)に従い専用に発行。Account → Access: Apps and Policies → Read、Include → 対象アカウント1件のみ。有効期限を設定。Write、IdP 設定、Workers、広範な Zero Trust 権限は付けない |

Variables に登録できるのは非機密情報のみ。照合スクリプトは入力値を出力しないが、GitHub Actions は Variables を自動マスクしないため、ステップの環境変数表示でアカウント ID や scope の JSON 全体が公開ログに載る可能性がある。既定の公開 `workers.dev` ホストを使う場合も、パスとアプリ名を含めて公開可能か確認する。

既存の `ACCESS_SCOPE_JSON` Secret は値を読み戻せない。移行時は対象アプリの設定を本人が再確認し、マージ前に同名の Variable を作成する。マージ後に保護 main の scope 照合で `SCOPE OK` を確認してから、旧 Secret だけを削除する。Variable が未登録でも旧 Secret には切り替わらない。

hostname はスキーム・ポートなしの小文字、path はルートなら /、他は /news のような単純なパス。Worker 全体なら worker_id を指定し path は /。公開 URI だけの構成では worker_id を null とする。Worker のみでホストの裏付けが返らない場合、複数の宛先、ワイルドカード等は停止する。メール、実値 JSON、トークンをファイル、コマンド引数、PR、ログに書かない。

## 単独運用の制限

手動起動は所有者 `ttokutake`（`github.actor_id` は文字列 `'8026028'`）による保護 main の実行に限る。定期実行にも同じ所有者条件を適用する。本番設定を変更しないため、**cloudflare-access-read** の **Required reviewers** は設定せず、起動後の再承認は行わない。この扱いを書き込みやデプロイ用の Environment に広げない。

- Environment は main ブランチだけを許可し、main の保護も維持する。管理者によるバイパスを有効にしない。照合コード、対象、期待値を変更するときは所有者が事前にレビューする。
- 起動時の `reviewed` は初回または変更時に上記の確認を済ませたことを意味する。同じ対象を再照合するためにダッシュボードの確認を繰り返す必要はない。対象や IdP・認証経路に心当たりのない変更がある場合は照合だけで済ませない。

## 実行と判定

- 初回は mode で scope を明示する。共通3項目（アカウント、本人メール、専用トークン）と ACCESS_SCOPE_JSON のみを使用する。アプリ名の完全一致が1件で、指定ホスト・パス、一意な IdP 参照、単独利用の Allow、本人メールのみ、および指定 IdP でのログイン方法のみを確認する。API から得た ID 等は処理内で一覧と詳細の整合性・型の検証だけに使用する。照合スクリプトの出力は固定の SCOPE OK と件数、または STOP と固定コードのみ。候補の保存や受け渡しは行わない。Google IdP の種別と有効性、実際の経路は管理者の別確認が必要。
- 通常は mode の既定値 compare で共通3項目と ACCESS_EXPECTED_JSON（本人が意図した設定と照合して記録した11項目）を使用する。初回成功は11項目の一致を意味しない。未設定時に別モードへ自動移行しない。手動入力欄に実値を入れない。

- PR では Node 26 で `node --test infra/access/audit.test.mjs`。標準 fetch の代わりにローカルの固定応答を使用し、資格情報は不要。
- 実測はレビュー済みのコードが保護 main に入った後のみ。Actions → Access read-only comparison → Run workflow で main を選び、上記確認後に reviewed をオンにする。起動後の承認操作は不要。条件を満たさずスキップされたジョブは照合結果に数えない。再実行は拒否する。
- 指定された手動・定期実行の照合に先立って別ジョブが cloudflare-builds-read の既存の CLOUDFLARE_ACCOUNT_ID、CLOUDFLARE_WORKER_TAG と専用 Secret CLOUDFLARE_BUILDS_READ_TOKEN を使用する。[Get Worker](https://developers.cloudflare.com/api/workers/methods/get/) で固定名の Worker だけを取得し、名前、登録タグとの一致、有効な HTTPS の workers.dev URL を確認する。Workers Metadata Read で取得できなければ停止する。既存の Variables は自動マスクされず、アカウント ID がステップに表示され得る。取得した ID は Builds と同じマスク処理後に同一ジョブ内だけで照合する。
- ジョブ間で渡すのは用途、run ID、コミット、アカウント、Worker ID、HTTPS ホストと取得時刻（分）から作る SHA-256 のみ。続く照合では、一覧・詳細のそれぞれで Worker の domain と self_hosted_domains が両方欠ける場合だけ、ルート限定で現在の分と直前9分の証拠を照合する。明示された矛盾は拒否する。期限切れなら新規に手動起動する。
- 対象 SHA を checkout し、依存追加なしで `node infra/access/audit.mjs` を実行。専用の環境値はこのステップだけに渡す。PR の checkout、成果物、入力 JSON は使わない。
- 公式 API の https://api.cloudflare.com/client/v4/accounts/{account_id}/access/ 配下で [apps 一覧](https://developers.cloudflare.com/api/zero-trust/access/applications/methods/list/)、[apps/{application_id}](https://developers.cloudflare.com/api/zero-trust/access/applications/methods/get/)、[policies/{policy_id}](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/get/) を GET する。リダイレクト禁止、各15秒。IdP 設定や OAuth 資格情報は取得しない。
- 一覧と詳細の両方で対象、名称、宛先、許可 IdP 1件、リダイレクト、セッション、ポリシー紐付けと順位を比較。ポリシーは reusable、app_count が1、allow、include が厳密に単一 email、require は [GET 応答形式](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/get/)の `login_method.id` がアプリの唯一の許可 IdP と厳密に一致する単一規則、exclude は明示的な空配列。compare では独立して記録した Google IdP ID を照合する。scope は ID の一致だけを確認し、IdP が実際に Google であることは管理者が確認する。追加の承認・分離・理由要求や OPTIONS バイパスが有効なら停止。
- 終了0の **MATCH: checked fields only** は比較項目だけの一致。IdP の稼働、別ゾーン、一覧から不可視の設定、Worker 実ルート、セッションや実効的な認可は証明しない。
- 終了1の **STOP** は未確認。scope モードのコードは停止段階を示し、原因を断定しない。`INPUT` は入力、`API` は各 GET の通信・応答形式、`INVENTORY` は一覧の完全性、`TARGET` は対象の特定・経路・関連付け、`WORKER_HOST` は Worker のホスト確認に必要な上位フィールドが両方欠落。最終照合の `POLICY_*` は不一致または項目不足の分類だけを返す。`POLICY_SHAPE` は比較形式、`POLICY_APP` はアプリ、`POLICY_IDP` は IdP 参照、`POLICY_SESSION` はリダイレクトとセッション、`POLICY_OPTIONS` はバイパス等、`POLICY_BINDING` と `POLICY_BINDING_FIELDS` は紐付けとその整合性、`POLICY_DECISION` は判定の種類、`POLICY_REUSE` は再利用・利用件数、`POLICY_INCLUDE` は許可対象、`POLICY_FILTERS_REQUIRE_<状態>_EXCLUDE_<状態>` は必須・除外規則それぞれの形式を指す。状態は `EMPTY`（空配列）、`MISSING`（項目なし）、`NULL`（null）、`TYPE`（想定外の型）、`NONEMPTY`（規則あり）、`MATCH`（Require が期待するログイン方法1件のみ）。Require が `MATCH` かつ Exclude が `EMPTY` の場合だけ照合を続ける。返却が不正な場合は `POLICY_CHECK` で停止する。
- compare モードの inputs は入力、scope は一覧の件数・ページ情報不足、複数ページ、同一ホスト、他 Worker や不明なアプリなど。drift or incomplete fields は差分または必要項目不足。invalid input or API failure は JSON 不正、403、429、タイムアウト、API エラー等。値や応答本文は表示しない。権限やレスポンス仕様を非公開で点検し、不明なら停止を維持する。別トークンへの切替や自動修正は行わない。

## 定期実行

通常の `compare` だけを毎日08:23 JST（23:23 UTC）に起動する。手動実行と直列化し、実行中の照合は中断しない。手動の `scope` や変数 `ACCESS_SCOPE_JSON` は定期実行に使わない。対象リポジトリ、既定の保護 main、最初の試行、所有者の名前とIDが一致した実行だけが、通常と同じ読み取りトークンと基準値を使用する。CloudflareやGitHubの設定は書き換えない。

[GitHubの定期実行](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)は遅延・欠落することがあり、公開リポジトリでは60日間活動がないと停止する。既定ブランチ変更や定期実行の再有効化によって起動者が変わる場合がある。所有者と一致しない場合は資格情報を使用せず、照合のスキップを Actions の失敗として表示する。最初の実行が `MATCH` を返したことを Actions で確認する。照合成功は実際のGoogleログインの確認ではない。

## 基準値を変更するとき

設定変更が意図したものだと所有者がダッシュボードで確認した後、[形式見本](expected.example.json)と同じ11項目を手元だけで記録し、既存の `cloudflare-access-read` Environment Secret `ACCESS_EXPECTED_JSON` を更新する。JSON・メール・トークンはチャット、PR、ログ、コマンド引数に転記しない。登録後に保護 main で `compare` を手動起動し、ローカルの確認ファイルを削除する。照合に失敗したからといって現状を無条件に基準にしない。

## Google OAuth の手動設定手順

[Cloudflare 公式 Google 手順](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google/)と対象チームの画面で再確認する。既存 IdP が正常ならテストと参照確認だけで終了する。以下の作成・変更は別途承認された場合に限る。

1. 既存の管理セッションと復旧経路を確保し、共有先と影響を確認。Google Cloud Console の対象プロジェクトで Google Auth Platform → Branding にアプリ名、サポート連絡先、管理連絡先を設定。Audience は個人アカウントなら External、Testing なら本人だけをテストユーザーに追加。組織限定の場合は適用可能な Internal を確認。不要なスコープや一般公開を追加しない。
2. Cloudflare Zero Trust → Settings → Team name and domain で実際のチームドメインを確認。Google Auth Platform → Clients → Create client → Web application で Authorized JavaScript origins に `https://<your-team-name>.cloudflareaccess.com`、Authorized redirect URIs に `https://<your-team-name>.cloudflareaccess.com/cdn-cgi/access/callback` を登録。プレースホルダーを実チーム名に置換し、公式画面と末尾まで一致させる。
3. Google 発行の Client ID と Client secret を管理者が Cloudflare Zero Trust の Identity providers → Google の承認済み専用設定に直接入力。既存共有 IdP は上書きしない。既存の秘密値を表示・取得せず、GitHub、チャット、ログ、画像には転記しない。
4. アプリを変更する前に IdP の Test を実施。本人認証と返るメールを非公開で確認し、許可 IdP と専用ポリシーを再点検。承認済みの検証時は別セッションで未認証の遮断、本人の成功、許可外のテスト利用者の拒否を順に確認する。検証できない項目は未確認とし、失敗時は元の管理経路を維持して中止する。

## ポリシーの変更計画（書き込みなし）

[policy.json](policy.json) には公開可能な制約だけを置く。変更対象のアカウント・アプリ・Worker・ポリシー・本人のメール・Google IdP はこのファイルから指定できない。本人のみを許可し、確認した Google IdP を必須にし、除外規則を増やさない。既存の11項目と Worker の証明は毎回必要。Google OAuth の手順は上記のまま。

- 初回は保護された最新 main で **Access policy plan (read only)** を手動実行する。既存の読み取り用 Environment だけを使い、新しいトークンは不要。既存の毎朝の照合とは別の処理。
- 初期値 `preserve` は「ポリシー固有のセッション期限を変えない」。現状を自動採用せず、当該期限の一致も主張しない。アプリの期限とは[別の設定](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/)。期限が明示されていない場合、アプリから継承した値と決めつけて書き込まない。
- 計画できる変更は明示的なポリシー期限を `24h` または `12h` に固定・短縮することだけ。今の設定を短くする提案ではない。形式は Biome の整形結果に限定し、重複キーも拒否する。実値は書かない。通常の CI は `node infra/access/plan.mjs --check` と既存のテストを資格情報なしで実行する。
- 導入後は本人が同一リポジトリに出した PR の CI 成功時、[workflow_run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run) で保護 main のコードだけを実行する。別ジョブで PR head SHA の JSON だけを GitHub API から読み、固定値だけを次に渡す。PR のソース・キャッシュ・成果物は実行しない。変更がなければ Cloudflare の照会を省く。手動起動では main 自体を検査する。最終ジョブで SHA と提案を再確認する。競合・更新時は古い計画を使わず、新しい CI から確認する。
- `PLAN: NO_CHANGE` は変更なし、`PIN_ONLY` は同値の固定案、`SHORTEN_ONLY` は短縮案。最後の再確認まで成功して初めて有効な計画であり、マージの必須チェックでも反映済みの証明でもない。`STOP` は不一致・対象外・確認失敗。既存の照合に加え、期限不明、MFA 設定、未知のフィールド、追加の制約、紐付け不整合、基準と異なる期限、延長等を拒否する。秘密値・応答本文は出力しない。

`UNKNOWN_FIELDS` の診断は、[GET 仕様](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/get/)にある追加の2項目だけを固定分類として出す。返却された所有アカウントは `OWNER_ACCOUNT_[MATCH|DIFFERENT|UNRECOGNIZED_SHAPE]`、他アカウントの WARP 認証にも関わる解決先設定は `POLICY_RESOLUTION_ACCOUNT_[EMPTY|MATCH|DIFFERENT|UNRECOGNIZED_SHAPE]`。その他のキーはトップレベルの個数のみ（`OTHER_TOP_LEVEL_FIELDS_<N>`）。同一や空でも保全可能とはみなさず、いずれも `STOP` のまま。数だけでは解消できない場合は、公式仕様の候補名を追加の固定分類として検証するか、管理者が非公開で該当フィールドだけを調べる。未知のキーや内容を公開 Actions ログへ出さず、調査完了までは反映を解禁しない。

API が補助識別子 `uid` を返す場合は、すでに対象ポリシーと紐付けを照合した正規の `id` と厳密に一致する場合だけ読み取りメタデータとして扱う。[再利用化 API での記述](https://developers.cloudflare.com/api/zero-trust/access/applications/policies/methods/make-reusable/)と同じく識別子であり、更新 API の本文には指定しない。値の不一致や不正な型は `STOP: POLICY_UID_MISMATCH`（他の停止理由も併記）を返す。識別子の値自体はログに出さない。

`connection_rules` を返した場合は [公式 GET スキーマ](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/get/)どおり、任意の `rdp` と、任意のクリップボード許可リスト2方向だけを検証する。省略と空は別の形として扱い、未知のキー・型・項目を受け入れない。不明な形式は `OTHER_CONTROLS CONNECTION_RULES_SCHEMA_UNSUPPORTED`、関連付けの値が違えば `BINDING_MISMATCH` で停止する。既知の形式は既存値と配列順を適用・復元用の本文にそのまま含めて、期限以外の値が一致することを確認する。接続ルール自体を変更したり、新しい既定値を採用したりはしない。

### 宣言と日次照合

日次照合と手動の `compare` は、変更プランと同じ [policy.json](policy.json) から再利用ポリシーの期限を読み取る。明示された `24h` / `12h` と異なれば `STOP: policy session duration drift` で失敗する。値を修正する処理はない。`preserve` のままなら、この期限は比較対象に追加しない。

`ACCESS_EXPECTED_JSON` の `session_duration` は **Accessアプリ自体** の期限で、再利用ポリシーの期限とは別。ポリシー期限だけの変更のために Secret を更新しない。承認済みの変更が反映されるまで、または復元後にコードの宣言が戻されるまでは差分になる。書き込み前プランは、この差分が正規の変更かを別途検証する。

### Accessアプリ自体の期限の宣言と計画

[application.json](application.json) はアプリ自体の期限だけを宣言する。初期値の `preserve` は既存の非公開基準との照合を維持する。値を明示すると、その項目だけはコードを照合基準にし、同じ期限を Secret に再登録する必要はない。既存のポリシー計画と書き込み・復元の前後確認も同じアプリ期限を参照する。対象のURL・本人の許可条件・Google IdP は引き続き既存の基準と照合し、このファイルでは変更できない。

ドメインを持たない Worker 向けアプリの `app-plan` も、実際に同値更新を検証したリクエスト形式で確認する。短縮案はアプリ本体の期限だけを差し替え、Worker の接続先と再利用ポリシーの紐付け（優先順位を含む）を維持する。短縮前の期限が既存基準と違えば停止する。`APP_SHORTEN_ONLY` は GET による計画のみで、変更承認・本番反映・復元の成功を示さない。

保護 main の **Access read-only comparison** を `app-plan` で実行すると、上記の宣言に対して `APP_PAYLOAD_READY`（変更せず現行値のまま更新・復元用の形式を確認）、`APP_IN_SYNC`（すでに一致）、`APP_SHORTEN_ONLY`（短縮の差分）を返す。対象や保護条件の不一致、期限が不明、延長の差分は停止する。これは読み取り計画だけで、反映には未対応。反映できるまでは既存の `preserve` を維持する。

### 本番での同値更新検証（期限や認証条件は変更しない）

`Access policy plan (read only)` の通常起動、PR、定期照合は読み取りのまま。ポリシー期限の短縮は別の手動操作であり、通常の起動に変更を含めない。以下は API が現行値を保存するかを一度だけ検証する別操作。

1. 保護 main の信頼済み最新 SHA と、管理者が確認済みの既存アカウント・ポリシーを指定して `operation=inspect-production` を実行する。出力に識別子や設定値は含めない。コードは既存の読み取り用基準に対して Worker・アプリ・ポリシー・本人と Google 条件を確認し、アプリ画面と API が未認証で Access へ転送されることを確かめる。GET 成功時にだけ保全計画の指紋を表示する。
2. 別に承認された場合だけ、上と同じ SHA・対象を指定して `operation=preserve-production` を新規実行し、`approved_plan` に乾式確認で表示された指紋を指定する。対象は入力だけで認可されず、既存の読み取り基準と照合する。専用の `cloudflare-access-production` は保護 main 限定、管理者バイパス不可、トークンは対象アカウント限定の短命な `CLOUDFLARE_ACCESS_WRITE_TOKEN`（[Access: Policies Write](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/update/)）。この同値操作は検証完了まで他の管理画面・ワークフローの変更と並行しない。
3. 書き込み前に照合をやり直し、公式の書き込み可能項目を値・配列順・省略のまま保持した復元用本文を暗号化する。暗号文の保存（1日）に成功しない限り進めない。暗号文の鍵はこの操作のトークンと実行・対象に結びつけ、秘密や復号本文は共有しない。直前の GET と保護 main を再確認し、同じ本文だけを1回 PUT。変更・タイムアウト・不明な応答は再試行せず、GET の照合結果を報告する。復元は自動実行せず、管理者が影響を確認し別途承認するまでバックアップと一時トークンを維持する。
4. `MATCH: ONE_PUT_PRESERVED` と後続の `MATCH: READ BACK AND UNAUTHENTICATED DENIAL`、本人の別セッションでの Google ログインを個別に確認する。片方をもう片方の証明にしない。条件付き更新は公式仕様で確認できておらず、直前の確認だけで完全に排他できるわけではない。この検証から、将来の設定差分の自動反映や復元が可能とは判断しない。

### ポリシー期限の限定変更と回復

Access コードの保護 main への反映後、読み取りリハーサルの `POLICY DURATION PREFLIGHT` は、いま選べる短縮候補（24h・12h）、短縮候補なし、または確認不能を表示する。既存の読み取り結果だけを使い、復元用本文の暗号化・復号をメモリ内で確認する。現行期限や本文は出力せず、Cloudflare には書き込まない。この結果は本番用トークン・実際の更新・復元・ログインの成功を示すものではない。

[同値更新の本番確認](https://github.com/ttokutake/basketball-news/actions/runs/49578094068)では、既存の GET 照合と未認証アクセス遮断を確認した。通常の PR、push、定期照合から PUT は起動しない。

- 短縮する場合は、`policy.json` の `session_duration` をレビューした `24h` または `12h` に変更し、保護 main に取り込む。元の期限がアプリから継承されている、値が不明、短くならない、または比較にずれがあれば停止する。宣言から変更できるのはこのポリシーの期限のみ。アプリの公開範囲・認証条件・接続ルールは変えない。
- `inspect-shortening` に同じ SHA・対象を指定して読取確認し、表示された指紋で本人の承認後に `shorten-production` を新規実行する。別の永続 Environment や追加トークンは不要。現行と宣言が一致していれば追加 PUT を行わない。
- 更新後の読み取りが完全一致し、Google を使わないアクセスが遮断されていることを確認した時だけ、`RECOVERY REFERENCE` を表示する。元に戻す場合は別承認で `restore-approved-shortening` を新規実行し、元の短縮 run ID と `RECOVERY REFERENCE` を指定する。対象・SHA・適用直後の実観測値（更新日時も含む）と復元資料の期待値が完全一致しなければ止める。この操作は元の期限だけを戻す。30分以内かつ元と同じ未失効の短命トークンが必要で、復元も1回のみ。不明な応答はGETで確認し、再送しない。
- 復元はコードを変更しない。成功後は短縮希望の撤回も含め、現在の宣言と実設定の差を別にレビューする。条件付き更新のない API のため同時編集は引き続き避ける。

### 対象外の設定変更を許可する前の条件

**期限短縮以外の設定を反映する機能は未実装。** 既存の定期照合と読み取り計画を利用する。接続ルール等の保全と復元、権限分離が確認できる実装までは書き込まない。計画だけを理由に異なる期限を main に取り込まない。[再利用ポリシー更新 API](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/update/) は PUT で、未指定の値が必ず残ることや他の変更と競合した場合の条件付き更新を、この仕様からは保証できない。アプリ全体の更新は対象外。以下を満たすまで読み取りだけを継続する。

1. 許可された項目だけの同値更新と復元を検証する。可能なら本番とは別の同形ポリシーを使う。本番の対象で試す場合は、値を変更しない1回の操作を本人が別に承認し、直前照合、設定の保全・復元、実効的な認証の確認を条件にする。期限、MFA、承認・分離・理由要求、全フィルター等の保持、競合時の中止、結果不明時の GET 再確認を含む。未確認項目がある間は変更しない。
2. 本番用は専用 Environment（保護 main 限定、本人の明示承認、管理者バイパス不可）と専用の Access: Policies Write 権限を分離。Builds 等のトークンを流用しない。push、定期実行、PR、再実行では反映せず、本人が指定した最新 SHA の初回だけで計画を再計算し、承認前後の同一性を確認する。
3. 管理セッションを維持し、変更前の再構成可能な値を非公開・暗号化で保管し復元を事前検証する。変更後の GET、未認証で画面と API が遮断されること、本人の別セッションで Google ログインできることを確認する。失敗時は停止し、対象と変更後の状態が確実に一致する場合だけ別承認で元に戻す。応答不明・部分反映・他者の変更を自動で上書きしない。

アプリの `app-plan` は期限が `preserve` の場合も、対象 Worker・Google ログイン・再利用ポリシーを保った更新と復元の内容を組み立てられるかも確認します。設定を安全に引き継げない場合は `STOP: APP_PAYLOAD_UNPROVEN_…` で停止（末尾は固定の判定箇所のみ。ドメイン差異時は詳細と一覧の形式、および他の更新項目の照合可否を同時に出力）します。計画は読み取り専用で、変更内容や秘密はログに出しません。定期実行と、Accessの実装が保護 main に入ったときは、既存の読み取り照合を実行します。照合が成功した場合は、追加のAPIリクエストなしで、同値更新と同じ本文の組み立て判定を `APP PREFLIGHT:` として出力します。`WORKER_DRAFT_READY` は本文を構成できたことだけを示し、実際にAPIが受理したことは示しません。この判定で照合の成否は変わりません。一覧と詳細の両方で、ポリシー参照の不一致（アカウント、補助 ID、期限、RDP、未知項目）とアプリ側の対象外項目を同時に分類します。Cloudflare が読み取りで付与するポリシーの作成・更新日時は、日時形式を検証し、更新本文には含めません。認証に影響し得る追加条件は引き続き拒否します。

### Worker 単位の Access アプリを同じ値で更新する確認

`Access read-only comparison` の `app-preserve` は、正確な main のコミットと確認済みチェックを指定した場合だけ、既存の保護された本番環境で現在と同じ設定を一度だけ送ります。期限制御の実変更ではありません。一覧・詳細・再利用ポリシーを先に照合し、Worker ID・ポリシーのリンクと順序・許可 IdP・期限は維持し、未設定のホスト名は追加しません。

アプリの更新専用に、既存の GitHub Environment `cloudflare-access-production` に `CLOUDFLARE_ACCESS_APP_WRITE_TOKEN` を登録します。対象 Cloudflare アカウントに限定した短命トークンに、[Access: Apps の Edit と Access: Apps and Policies の Read](https://developers.cloudflare.com/fundamentals/api/reference/permissions/) を付けます。後者は更新の前後でアプリと再利用ポリシーを読み戻すためです。ポリシー更新用の `CLOUDFLARE_ACCESS_WRITE_TOKEN` とは別で、既存のシークレットを上書きしません。自動照合は既存の読み取り用トークンのままです。

書き込みの前後で匿名の画面・APIが Access に転送されることを確認し、書き込み後に設定を読み戻します。API が拒否した場合は、設定と保護の一致を確認できたときだけ、固定の結果に HTTP ステータスを添えます。API がタイムアウトしても再送しません。直前の証跡は既存方式の暗号化で1日だけ保管します。自動復元や Google ログイン実機の確認は行いません。

### Worker アプリ期限の一時試験と復元

- **Access read-only comparison** の新規実行で、保護された `main`、`app-duration-trial`、確認チェックを選ぶ。revision・source_run は空欄にする。既存の構成と期限が基準に一致し、12時間への短縮になる場合に限る。本人による承認を得てから起動する。この試験は `application.json` の平常時の宣言を変更しない。
- 書き込み前に、既存の `cloudflare-access-production` の短命 `CLOUDFLARE_ACCESS_APP_WRITE_TOKEN` で元の本文を暗号化して保存する。試験は本体期限だけを変更し、APIで12時間を読んだら同じ実行の中で元の値に戻す。再利用ポリシー、Google IdP、Worker の紐付けは維持する。成功は `MATCH: APP_TRIAL_SHORTENED_AND_RESTORED`。自分でログインして動作を試す必要はない。
- 中断した場合は新しい試験を起動し直さない。同じ main コミット、同じ未失効トークンで、バックアップ作成から30分以内に `app-duration-recover` と元の試験の `source_run` を指定する（revision は空欄）。復元前に、試験時と同じ対象・ポリシー・認証設定かを読み取って確認する。元に戻っていれば書き込まない。復元が拒否された場合は別の設定を上書きせず、対象アプリの期限だけを管理者が確認する。

### アプリの期限をコードから反映・元に戻す

1. `infra/access/application.json` に希望する期限（`12h` または `24h`）を書き、PRでレビューして保護された `main` にマージする。現在の設定を維持する場合は `preserve` のままにする。対象が既存の Worker・ポリシーと一致し、前回レビューした宣言値から短縮できる場合のみ反映する。最初の変更で前回の宣言が `preserve` の場合だけ、登録済みの読み取り基準を使う。宣言と違う本番値を新しい基準として自動採用しない。
2. **Access read-only comparison** の **Run workflow** で `main`、`app-apply`、確認チェックを選ぶ。`revision` と `source_run` は空欄で1回実行する。既存のアプリ用書き込みトークンを使い、`preserve` または同じ値なら書き込まない。別の設定は変更しない。成功は `MATCH: APP_DECLARED_DURATION_APPLIED` と次回の読み取り照合で確認できる。反映前は期限の差分が出る。
3. 直ちに戻す場合は、バックアップを作成してから30分以内に、同じ `main` のまま `app-rollback` を選び、`source_run` に反映の実行IDを入れる。復元まで同じトークンを維持する。適用後の状態が一致する場合だけ元の値に戻し、`MATCH: APP_DECLARED_DURATION_RESTORED` で確認する。復元後は宣言も元の値（または以前の `preserve`）に戻す。それ以外の設定も変更されていた場合や復元期限を過ぎた場合には、この操作は書き込まない。

`app-duration-trial` は実行内で自動復元する試験、`app-apply` は宣言値を残す運用。定期照合は読み取りのみ。
