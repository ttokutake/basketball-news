import { type FormEvent, useState } from "react";
import { BrowserNetworkError, feedUrl } from "./feed";
import {
  basketball,
  maxFeeds,
  type Subscription,
  saveSubscriptions,
  subscribe,
} from "./subscriptions";

export function FeedManager({
  feeds,
  failed,
  onChange,
}: {
  feeds: Subscription[];
  failed: string[];
  onChange: (next: Subscription[]) => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState<string>();
  const missing = basketball.filter(
    (item) => !feeds.some((f) => f.url === item.url),
  );

  function save(next: Subscription[], message: string) {
    if (next.length > maxFeeds) {
      setNotice("購読できるのは20件までです。");
      return false;
    }
    try {
      saveSubscriptions(next);
    } catch {
      setNotice("保存できません。ブラウザのストレージ設定を確認してください。");
      return false;
    }
    onChange(next);
    setConfirm(undefined);
    setNotice(message);
    return true;
  }
  async function add(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    if (value.length > 32768) {
      setNotice("入力が長すぎます。分けて登録してください。");
      return;
    }
    const lines = value.split(/\r?\n/).map((line) => line.trim());
    const seen = new Set<string>();
    const next = [...feeds];
    const failed: string[] = [];
    const results: string[] = [];
    let attempted = 0;
    setBusy(true);
    setNotice("フィードを確認中…");
    try {
      for (const [index, input] of lines.entries()) {
        if (!input || seen.has(input)) continue;
        const row = `${index + 1}行目`;
        function reject(reason: string) {
          failed.push(input);
          results.push(`${row}　${reason}`);
        }
        let url: string;
        try {
          url = feedUrl(input);
          if (new URL(url).hostname === location.hostname)
            throw new Error("Self");
        } catch {
          seen.add(input);
          reject("公開フィードのHTTPS URLを確認してください。");
          continue;
        }
        if (seen.has(url)) continue;
        seen.add(url);
        if (feeds.some((f) => f.url === url)) {
          reject("このフィードは購読済みです。");
          continue;
        }
        if (next.length >= maxFeeds || attempted >= maxFeeds) {
          reject("購読・一度の取得は20件までです。");
          continue;
        }
        attempted++;
        try {
          const item = await subscribe(url);
          if (!form.isConnected) return;
          next.push(item);
          results.push(`${row}　${item.title} を登録しました。`);
        } catch (error) {
          if (!form.isConnected) return;
          reject(
            error instanceof BrowserNetworkError
              ? "ブラウザから直接取得できません。接続と配信元の読み取り許可を確認してください。"
              : "読み込めませんでした。記事のある公開RSS・Atomか確認してください。",
          );
        }
      }
      const count = next.length - feeds.length;
      const summary =
        results.length > 1
          ? `登録 ${count}件・未登録 ${failed.length}件\n`
          : "";
      const message = summary + results.join("\n");
      if (count && !save(next, message)) return;
      if (!count) setNotice(message);
      setValue(failed.join("\n"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="feeds" aria-label="フィード管理">
      <form onSubmit={add} noValidate>
        <label htmlFor="feed-url">RSSフィードのURL</label>
        <textarea
          id="feed-url"
          rows={3}
          inputMode="url"
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          placeholder="1行に1つのURL"
          required
          value={value}
          disabled={busy}
          onChange={(event) => {
            setValue(event.target.value);
            setNotice("");
          }}
        />
        <button type="submit" disabled={busy || !value.trim()}>
          {busy ? "処理中…" : "登録"}
        </button>
        <p>
          ブラウザで直接読める公開RSS・Atomに対応しています。購読先はこのブラウザに保存します。
        </p>
      </form>
      {notice && <p role="status">{notice}</p>}
      <h2>
        購読中 <span>{feeds.length}</span>
      </h2>
      {!feeds.length && <p>購読中のフィードはありません。</p>}
      <ul>
        {feeds.map((feed) => (
          <li key={feed.url}>
            <div>
              <strong>{feed.title}</strong>
              <small>{feed.url}</small>
              {failed.includes(feed.url) && (
                <small className="failed">取得できませんでした</small>
              )}
            </div>
            {confirm === feed.url ? (
              <div className="remove-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirm(undefined)}
                >
                  キャンセル
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className="remove"
                  onClick={() =>
                    save(
                      feeds.filter((f) => f.url !== feed.url),
                      `${feed.title} を削除しました。`,
                    )
                  }
                >
                  削除する
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={busy}
                aria-label={`${feed.title} を削除`}
                onClick={() => {
                  setConfirm(feed.url);
                  setNotice("");
                }}
              >
                削除
              </button>
            )}
          </li>
        ))}
      </ul>
      {missing.length > 0 && (
        <section className="recommended">
          <div>
            <strong>おすすめ · バスケニュース</strong>
            <small>NBA・Bリーグの5配信</small>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              save([...feeds, ...missing], "バスケニュースを追加しました。")
            }
          >
            未登録の{missing.length}件を追加
          </button>
        </section>
      )}
    </section>
  );
}
