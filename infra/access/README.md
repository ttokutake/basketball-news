# Cloudflare Access の読み取り照合

[access.json](access.json) は既存設定の照合に使います。このリポジトリから Cloudflare Access を書き換える経路はありません。Worker 本体の配信は別の権限で継続します。

[PR の必須チェック](../../.github/workflows/access-drift.yml) は保護された main のコードで実行します。PR からは宣言だけを読み取り、main・PR・本番が一致することを確認します。Worker の割り当て、アプリとポリシーの期限、Google ログイン条件、許可先、[ポリシーの利用先](https://developers.cloudflare.com/api/zero-trust/access/policies/usage/methods/get/) が対象です。両アプリのトップとバスケの一覧 API で未認証アクセスが Access に転送されることも確認します。

## 共有ポリシーの引き継ぎ

- 既存の `basketball-news` と `supermarket-flyers` の2アプリ、許可済みの2人を照合します。別のアプリ、未登録のアドレス、欠落や重複は拒否します。
- 移行前の main でも照合できるよう、既存の `ACCESS_OWNER_EMAIL` は維持し、保護 main 専用の `cloudflare-read` で `ACCESS_ALLOWED_EMAILS_JSON` に追加の1件だけを別名とメールの組で登録します。形式例は `[["partner","second@example.test"]]` です。実際のメールを Git やログに残さないでください。[必要な読み取り権限](../../README.md) は変わりません。
- 切替前に両側の照合を必須とし、設定変更を凍結します。移行PRに対する旧mainの照合では、成功表示に加えて `MATCH: DECLARED` を確認します。`PLAN` や `STOP` が出たら進めません。進行中の適用がないことを確認し、旧書き込みを停止してから移行します。
- 次の PR で新しい main の照合が成功し、旧反映ジョブが動いていないことを確認します。その後の共有ポリシーの管理はチラシ側だけに集約します。移行中は両側とも書き込みません。バスケの保護解除とチラシ側の利用先宣言の変更は別の作業です。
- 問題があれば書き込み停止を維持し、GET で両アプリと既存の許可先を確認します。旧1人宣言と旧書き込み経路を一緒に戻すと許可先の削除を計画し得るため、照合部分だけを修正します。

## Google OAuth を作成・再設定するとき

1. Google Cloud の Google Auth Platform で Audience と、必要なら自分のテストユーザーを設定します。
2. Cloudflare Zero Trust の Google ログイン方式の設定画面にあるコールバック URL を確認し、Google 側で Web アプリの OAuth クライアントを作成して、そのURLを承認済みリダイレクトURIとして登録します。
3. クライアントIDとシークレットを Cloudflare の Google ログイン方式に登録します。既存の共有 Allow ポリシーで Google を条件に指定します。クライアントシークレットは Git に入れません。
4. 連携先の作り直しで識別子が変わったら、管理対象外の移行として、新しい連携を確認してからGitのセレクタを更新します。通常のPRではセレクタを変更できません。対象アカウントIDと新しいGoogle IdPのUUIDから、`reconcile.mjs` の `googleSelector` で算出します。シークレットは使いません。AccessアプリやGoogle OAuthクライアント自体の新規作成は手動です。
