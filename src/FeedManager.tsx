import { type FormEvent, useState } from "react";
import { feedUrl, maxUrlLength } from "./feed";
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
    let url: string;
    try {
      url = feedUrl(value);
      if (new URL(url).hostname === location.hostname) throw new Error("Self");
    } catch {
      setNotice(
        "公開フィードのHTTPS URLを確認してください。認証情報や任意のクエリは使えません。",
      );
      return;
    }
    if (feeds.some((f) => f.url === url)) {
      setNotice("このフィードは購読済みです。");
      return;
    }
    if (feeds.length >= maxFeeds) {
      setNotice("購読できるのは20件までです。");
      return;
    }
    setBusy(true);
    setNotice("フィードを確認中…");
    try {
      const item = await subscribe(url);
      if (!form.isConnected) return;
      if (save([...feeds, item], `${item.title} を追加しました。`))
        setValue("");
    } catch {
      setNotice(
        "読み込めませんでした。公開中のRSS・Atomで、記事があるか確認してください。",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="feeds" aria-label="フィード管理">
      <form onSubmit={add} noValidate>
        <label htmlFor="feed-url">フィードを追加</label>
        <div className="feed-input">
          <input
            id="feed-url"
            type="url"
            inputMode="url"
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            placeholder="https://example.com/feed.xml"
            maxLength={maxUrlLength}
            value={value}
            disabled={busy}
            onChange={(event) => {
              setValue(event.target.value);
              setNotice("");
            }}
          />
          <button type="submit" disabled={busy || !value.trim()}>
            追加
          </button>
        </div>
        <p>
          公開RSS・AtomのURLをこのブラウザに保存します。直接読めない場合は中継するため、非公開URLは入力しないでください。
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
