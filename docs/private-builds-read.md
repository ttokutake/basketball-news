# 本人の端末で Workers Builds の現状を確認する（一時手順）

マージと実データの取得は別に承認する。自動適用や基準値の変更は行わない。手動で起動するたびに本番情報が暗号化されて GitHub に送られる。実行は承認した1回に限る。

## 実行前

- 所有者本人の非共有端末と本人だけが読める、同期対象外のホームを使う。共有 Desktop、CI、共用端末、画面共有中の実行は禁止。Git、Node 26、本人の GitHub CLI（Actions の実行・取得可）、Windows の tar または Unix の unzip が必要。Cloudflare のログインやトークンのコピーは不要。
- 保護 main の取り込み後に、承認された40桁の SHA と変更内容を確認する。信頼できるクリーンな checkout をその SHA に合わせる。コードと依存ファイルを確認し、デバッグ出力やプロセスダンプを有効にしない。
- リポジトリ直下で次の1コマンドを実行する。SHA は実際の承認済みコミットに置換する。

```sh
node scripts/receive-builds.mjs <承認済みmainのSHA>
```

## 鍵と取得範囲

本人の端末で RSA 3072 ビット鍵を毎回生成する。秘密鍵は受信プロセスのメモリ内だけで使用する。公開鍵は本人認証済みの GitHub API リクエストで対象 SHA と同時に指定し、その実行中に固定する。所有者の GitHub アカウントと保護 main を信頼する。公開鍵は事前登録しないため、本人の権限を持つ第三者による別の実行は防げない。Actions 画面からの直接入力、第三者が渡した公開鍵、再実行は使用しない。所有者 ID・リポジトリ ID・実行者・保護 main・初回の試行をワークフローで制限する。

既存の読み取り専用環境で Worker 名から tag を解決し、#23 と同じトリガー検証を通った場合だけ tag と8項目を選ぶ。実行用トークン、環境変数、API 応答全体は格納しない。コマンド文字列は機密情報を含む可能性があるため、復号後も非公開で扱い実行しない。

AES-256-GCM で暗号化し、毎回異なる AES 鍵を RSA-OAEP（SHA-256）で包む。追加認証データにリポジトリ、ワークフロー、Worker 名、SHA、実行 ID、試行番号を含める。公開リポジトリ上の成果物は暗号文だけで保持期間は1日。暗号化自体は送信元を証明しない。受信側では dispatch が返した実行 ID のみを使い、GitHub API 上で実行者、対象、SHA、初回の成功、作成から10分以内、単一の成果物と SHA-256 を検証する。手渡されたファイルは復号しない。

## 確認後

1. 表示された専用ディレクトリの review.json を本人だけで確認する。承認前に値を Git、チャット、ログへ貼らない。tag の登録、8項目の公開可否、基準値の導入、比較は別途判断する。
2. 実行 URL の Artifacts から builds-sealed を削除する。失敗時も成果物の有無を確認する。ローカルの専用ディレクトリは確認が終わり次第、残った ZIP も含めて削除する。プロセス終了後は復号鍵を復元できない。中断時は勝手に再試行せず、実行結果を確認する。
3. 通常照合が成功したら専用ワークフロー・送受信スクリプト・専用テストと受け渡し用コールバックを別途撤去する。初回照合の廃止は通常の比較を確認してから判断する。

## 受信後の候補作成（通信・登録なし）

本人専用の同期されない場所にある未編集の review.json を使います。保護 main のレビュー済みコードを別フォルダーに取得し、ルートで Windows PowerShell から実行します。実行ポリシーで拒否されたら変更せず停止します。Git と PowerShell 以外の追加インストールは不要です。

```powershell
$review = Read-Host 'Full path to private review.json'
.\scripts\prepare-baseline.ps1 -Review $review
```

元ファイルと同じ非公開フォルダーに candidate.json を新規作成します。既存ファイルは上書きしません。元の順序・型・キーが一致した8項目だけを固定の repository と組み合わせます。値の機密性は自動判定できません。本人だけでエディターで開き、配列・パス・コマンドに資格情報、個人情報、非公開の識別子等がないか確認します。コマンドを実行しません。少しでも疑わしければ公開を止めます。どちらのファイルもリポジトリに置かず、チャットにも送信しません。

## 別途承認後の登録順序

1. Secret 対応版が保護 main に入ったことを確認します。過去の実行を再実行しません。本人が既存の GitHub CLI で対象 Environment を管理できる場合に限り、次を同じ PowerShell で実行できます。デバッグや記録を無効にし、入力は受信時のままのファイルを使用します。失敗したら停止します。

```powershell
& {
    $ErrorActionPreference = 'Stop'
    try {
        $data = Get-Content -LiteralPath $review -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($data.tag -isnot [string] -or $data.tag -cnotmatch '\A[a-f0-9]{32}\z') { throw }
        $data.tag | gh variable set CLOUDFLARE_WORKER_TAG --repo ttokutake/basketball-news --env cloudflare-builds-read
        if ($LASTEXITCODE -ne 0) { throw }
    } catch { throw 'STOP: check read environment' }
}
```

2. 読み取り側の Environment Variable に tag を登録します。トークンは Environment Secret に限定します。旧 tag Secret は変数による照合成功まで保持します。production への転送や job output はありません。将来の書き込み有効化には独立した対象の再確認と別承認が必要です。
3. 公開を承認した場合だけ、別 PR で workers-builds.json の expected に候補の8項目を反映します。公開 PR を作る時点で履歴に残ります。変更はこの1ファイルだけに限定します。PR の drift は main を読むため、初回は未設定でスキップされます。
4. 初回取り込み時は旧 expected が null なので差分があれば plan が停止し、apply は走りません。protected main の plan で GET と `match: 8 fields` を確認します。必要な手動確認は Production Builds plan and apply の main で verify_credential をオフにします。通常照合は trigger_name と tag の一致も要求します。初回取得だけではこの一致は未確認です。不一致や判定不能なら停止します。
5. 次の同一リポジトリ PR の CI 後に Production Builds drift で同じ main SHA の GET と一致を確認します。時刻指定の定期実行はありません。スキップを成功扱いせず、両方の実測成功後に初回専用コードの撤去を検討します。
