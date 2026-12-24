import { type FormEvent, useEffect, useRef, useState } from "react";
import { BrowserNetworkError, feedUrl } from "./feed";
import {
  maxFeeds,
  type Subscription,
  saveSubscriptions,
  subscribe,
} from "./subscriptions";

const names = new Intl.Collator("ja", { numeric: true, sensitivity: "accent" });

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
  const [error, setError] = useState("");
  const [toast, setToast] = useState<{ message: string }>();
  const [pending, setPending] = useState<Subscription>();
  const [removeError, setRemoveError] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const sorted = [...feeds].sort((a, b) => names.compare(a.title, b.title));

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(undefined), 3000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (pending) dialog.current?.showModal();
  }, [pending]);

  useEffect(() => {
    if (error && textarea.current) textarea.current.scrollTop = 0;
  }, [error]);

  function save(next: Subscription[]) {
    try {
      saveSubscriptions(next);
    } catch {
      return false;
    }
    onChange(next);
    return true;
  }

  // The native close event can arrive after the next deletion starts.
  function closeDialog() {
    setPending(undefined);
    dialog.current?.close();
  }

  function remove(feed: Subscription) {
    if (!save(feeds.filter((f) => f.url !== feed.url))) {
      setRemoveError(true);
      return;
    }
    const index = sorted.indexOf(feed);
    const rows = list.current?.children;
    const neighbor = rows?.item(index + 1) ?? rows?.item(index - 1);
    closeDialog();
    (neighbor?.querySelector("button") ?? heading.current)?.focus();
    setToast({ message: "削除しました" });
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (busy || !value.trim()) return;
    setToast(undefined);
    const form = event.currentTarget;
    if (value.length > 32768) {
      setError("入力が長すぎます。分けて登録してください。");
      return;
    }
    const lines = value.split(/\r?\n/).map((line) => line.trim());
    const seen = new Set<string>();
    const next = [...feeds];
    const failed: string[] = [];
    const reasons = new Map<string, number[]>();
    let attempted = 0;
    setBusy(true);
    setError("");
    try {
      for (const input of lines) {
        if (!input || seen.has(input)) continue;
        function reject(reason: string) {
          failed.push(input);
          const rows = reasons.get(reason) ?? [];
          rows.push(failed.length);
          reasons.set(reason, rows);
        }
        let url: string;
        try {
          url = feedUrl(input);
          if (new URL(url).hostname === location.hostname)
            throw new Error("Self");
        } catch {
          seen.add(input);
          reject("公開HTTPS URLが必要です。");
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
        } catch (error) {
          if (!form.isConnected) return;
          reject(
            error instanceof BrowserNetworkError
              ? "接続を確認してください。"
              : "読み込めませんでした。",
          );
        }
      }
      const count = next.length - feeds.length;
      if (count && !save(next)) {
        setError(
          "保存できません。ブラウザのストレージ設定を確認してください。",
        );
        return;
      }
      if (failed.length) {
        // Number the remaining lines, so they match the editable text.
        const summary = count
          ? `登録 ${count}件・未登録 ${failed.length}件\n`
          : "";
        const details = Array.from(reasons, ([reason, rows]) =>
          reasons.size === 1 ? reason : `${rows.join("、")}行目　${reason}`,
        ).join("\n");
        setError(summary + details);
      } else if (count) {
        setToast({ message: `${count}件を登録しました` });
      }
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
          ref={textarea}
          id="feed-url"
          rows={3}
          inputMode="url"
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          placeholder="公開URLを1行に1つ"
          required
          value={value}
          readOnly={busy}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "feed-errors" : undefined}
          onChange={(event) => {
            setValue(event.target.value);
            setError("");
            setToast(undefined);
          }}
        />
        <div>
          <button type="submit" aria-disabled={busy || !value.trim()}>
            {busy ? "処理中…" : "登録"}
          </button>
          <div id="feed-errors" role="status" aria-atomic="true">
            {error}
          </div>
        </div>
      </form>
      <h2 ref={heading} tabIndex={-1}>
        購読中 <span>{feeds.length}</span>
      </h2>
      {!feeds.length && <p>購読中のフィードはありません。</p>}
      <ul ref={list}>
        {sorted.map((feed) => (
          <li key={feed.url}>
            <div>
              <strong>{feed.title}</strong>
              <small>{feed.url}</small>
              {failed.includes(feed.url) && (
                <small className="failed">取得できませんでした</small>
              )}
            </div>
            <button
              type="button"
              disabled={busy}
              aria-label={`${feed.title} を削除`}
              aria-haspopup="dialog"
              onClick={() => {
                setToast(undefined);
                setRemoveError(false);
                setPending(feed);
              }}
            >
              削除
            </button>
          </li>
        ))}
      </ul>
      <dialog
        ref={dialog}
        aria-labelledby="remove-title"
        aria-describedby="remove-feed"
        onCancel={() => setPending(undefined)}
      >
        <h2 id="remove-title">フィードを削除しますか？</h2>
        <p id="remove-feed">
          <strong>{pending?.title}</strong>
          <small>{pending?.url}</small>
        </p>
        {removeError && (
          <p role="alert" className="failed">
            削除を保存できませんでした。ブラウザのストレージ設定を確認してください。
          </p>
        )}
        <div className="remove-actions">
          <button type="button" onClick={closeDialog}>
            キャンセル
          </button>
          <button
            type="button"
            className="remove"
            onClick={() => pending && remove(pending)}
          >
            削除する
          </button>
        </div>
      </dialog>
      <div className="feed-toast" aria-live="polite" aria-atomic="true">
        {toast && <span>{toast.message}</span>}
      </div>
    </section>
  );
}
