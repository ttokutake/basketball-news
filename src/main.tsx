import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { loadCached } from "./cache";
import { FeedManager } from "./FeedManager";
import { type Headline, NEWS_TTL, type News } from "./news";
import {
  createReader,
  type Subscription,
  subscriptions,
} from "./subscriptions";
import {
  LanguageControl,
  TranslatedText,
  TranslationProvider,
  useTranslationAvailable,
} from "./translation";
import "./style.css";

function useNews(
  key: string,
  refreshOnMount: boolean,
  load: (retry: boolean) => Promise<News>,
) {
  const [value, setValue] = useState<News>();
  const [status, setStatus] = useState<
    "loading" | "updating" | "ready" | "error"
  >("loading");
  const [attempt, setAttempt] = useState(0);

  const refresh = useRef(refreshOnMount);
  useEffect(() => {
    let active = true;
    loadCached<News>(
      key,
      NEWS_TTL,
      () => load(attempt > 0),
      (data, state) => {
        if (active) {
          setValue(data);
          setStatus(state === "stale" ? "updating" : "ready");
        }
      },
      isComplete,
      refresh.current || attempt > 0,
    ).catch(() => {
      if (active) setStatus("error");
    });
    return () => {
      active = false;
    };
  }, [key, attempt, load]);

  return {
    value,
    status,
    retrying: attempt > 0 && (status === "loading" || status === "updating"),
    retry: () => {
      setStatus(value ? "updating" : "loading");
      setAttempt(attempt + 1);
    },
  };
}

function RequestStatus({
  news,
  feeds,
  first,
}: {
  news: ReturnType<typeof useNews>;
  feeds: Subscription[];
  first: boolean;
}) {
  const { status, value, retry, retrying } = news;
  const empty = first && !value?.items.length;
  const failed = first && status === "ready" ? value?.unavailable : undefined;
  if (status === "ready" && !failed?.length)
    return empty ? <p>表示できる記事はありません。</p> : null;

  const notice = retrying || status === "error" || Boolean(failed?.length);
  let message = status === "loading" ? "読み込み中…" : "更新中…";
  let detail = "";
  if (failed?.length) {
    message = "取得できなかった配信元";
    if (failed.length > 1) message += `（${failed.length}件）`;
    detail = failed
      .map((url) => feeds.find((feed) => feed.url === url)?.title || url)
      .join("、");
  } else if (status === "error") {
    if (empty) {
      message = "記事を取得できませんでした";
      detail = "しばらくしてからもう一度お試しください。";
    } else if (value?.items.length) {
      message = "記事を更新できませんでした";
      detail = "前回の記事を表示しています";
    } else {
      message = "続きを取得できませんでした";
    }
  }

  return (
    <div
      className={
        notice ? (empty ? "empty news-notice" : "news-notice") : undefined
      }
    >
      <div role="status" aria-atomic="true">
        {notice ? <strong>{message}</strong> : <p>{message}</p>}
        {detail && (
          <span className="news-detail" title={detail}>
            {detail}
          </span>
        )}
      </div>
      {notice && (
        <button
          type="button"
          className="news-retry"
          aria-disabled={retrying}
          onClick={retrying ? undefined : retry}
        >
          再試行
        </button>
      )}
    </div>
  );
}

const date = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  dateStyle: "medium",
  timeStyle: "short",
});

function Metadata({ item }: { item: Headline }) {
  return (
    <p className="metadata">
      {item.publisher}{" "}
      {item.publishedAt && (
        <time dateTime={item.publishedAt}>
          {date.format(new Date(item.publishedAt))}
        </time>
      )}
    </p>
  );
}

function ArticleImage({ url }: { url?: string }) {
  const [failed, setFailed] = useState(false);
  if (!url || failed)
    return <span aria-hidden="true" className="article-image no-image" />;
  return (
    <img
      className="article-image"
      loading="lazy"
      src={url}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function HeadlineThumbnail({ url }: { url?: string }) {
  const slot = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = slot.current;
    if (!element || !url) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && entry.intersectionRatio > 0) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { threshold: 0.01 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [url]);

  if (!url || failed)
    return <span aria-hidden="true" className="headline-thumbnail no-image" />;
  return (
    <span className="headline-thumbnail" ref={slot} aria-hidden="true">
      {visible && (
        <img
          src={url}
          loading="lazy"
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

function ArticleView({ item }: { item: Headline }) {
  const [showOriginal, setShowOriginal] = useState(false);
  const canTranslate = useTranslationAvailable() && item.language === "en";
  const translate = canTranslate && !showOriginal;
  const paragraphs = item.summary?.split("\n").filter(Boolean) ?? [];
  return (
    <article>
      <h2>
        <TranslatedText text={item.title} enabled={translate} />
      </h2>
      {item.language === "en" && (
        <LanguageControl
          article
          original={showOriginal}
          onChange={setShowOriginal}
        />
      )}
      <Metadata item={item} />
      {paragraphs.length > 0 && (
        <p className="metadata">RSS配信分を表示しています。</p>
      )}
      <ArticleImage key={item.thumbnailUrl} url={item.thumbnailUrl} />
      {!paragraphs.length && <p>本文は配信元でご覧ください。</p>}
      {paragraphs.map((paragraph, index, paragraphs) => (
        <p
          key={
            paragraph +
            ":" +
            paragraphs.slice(0, index).filter((text) => text === paragraph)
              .length
          }
        >
          <TranslatedText text={paragraph} enabled={translate} />
        </p>
      ))}
      <footer>
        <a href={item.url} rel="noreferrer">
          配信元で記事を読む <span aria-hidden="true">↗</span>
        </a>
      </footer>
    </article>
  );
}

const isComplete = (news: News) => news.unavailable.length === 0;

// Limit initial loading to three pages including the first one.
const initialPages = 3;
type Alignment = { remaining: number; stop: () => void };

function useInitialAlignment() {
  const [active, setActive] = useState(true);
  const stop = useCallback(() => setActive(false), []);
  useLayoutEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const options = { passive: true, signal: controller.signal };
    for (const event of ["wheel", "touchmove", "scroll", "pointerdown"]) {
      window.addEventListener(event, stop, options);
    }
    window.addEventListener(
      "keydown",
      (event) => {
        if (
          [
            "ArrowUp",
            "ArrowDown",
            "PageUp",
            "PageDown",
            "Home",
            "End",
            " ",
          ].includes(event.key)
        )
          stop();
      },
      options,
    );
    return () => controller.abort();
  }, [active, stop]);
  return active ? { remaining: initialPages, stop } : undefined;
}

function NextNewsPage({
  alignment,
  previous,
  after,
  open,
  translate,
}: {
  alignment?: Alignment;
  previous: string | null;
  after: string;
  open: (item: Headline) => void;
  translate: boolean;
}) {
  const marker = useRef<HTMLDivElement>(null);
  const [load, setLoad] = useState(false);
  const preload = Boolean(alignment);
  useEffect(() => {
    if (preload) setLoad(true);
  }, [preload]);
  useEffect(() => {
    const element = marker.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && entry.intersectionRatio > 0) {
          setLoad(true);
          observer.disconnect();
        }
      },
      { threshold: 0.01 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return load ? (
    <NewsView
      alignment={alignment}
      previous={previous}
      after={after}
      open={open}
      translate={translate}
    />
  ) : (
    <div ref={marker} className="news-page-marker" aria-hidden="true" />
  );
}

const ReaderContext = createContext<{
  reader: ReturnType<typeof createReader>;
  feeds: Subscription[];
  onFailures: (failures: string[]) => void;
} | null>(null);

function NewsView({
  alignment,
  previous,
  onHead,
  after,
  open,
  translate,
}: {
  alignment?: Alignment;
  previous: string | null | undefined;
  onHead?: (id: string) => void;
  after?: string;
  open: (item: Headline) => void;
  translate: boolean;
}) {
  const context = useContext(ReaderContext);
  if (!context) throw new Error("Missing reader");
  const { reader, onFailures, feeds } = context;
  const load = useMemo(
    () => (retry: boolean) => reader.load(after, retry),
    [reader, after],
  );
  const news = useNews(
    `${reader.key}|${after ?? ""}`,
    !after && previous === undefined,
    load,
  );
  useEffect(() => {
    if (after) return;
    if (news.status === "error") onFailures(feeds.map((f) => f.url));
    else if (news.status === "ready" && news.value)
      onFailures(news.value.unavailable);
  }, [after, onFailures, news.status, news.value, feeds]);
  const next = news.value?.nextCursor;
  const items = news.value?.items;
  const complete =
    news.status === "ready" && news.value && isComplete(news.value);
  const head = complete && items?.[0]?.id;
  useLayoutEffect(() => {
    if (head && onHead && previous === undefined) onHead(head);
  }, [head, onHead, previous]);
  const boundary = complete && previous ? previous : null;
  const found = boundary && items?.some((item) => item.id === boundary);
  const card = useRef<HTMLLIElement>(null);
  const stop = alignment?.stop;
  const canContinue = Boolean(next && alignment && alignment.remaining > 1);
  useLayoutEffect(() => {
    if (!stop || news.status === "loading" || news.status === "updating")
      return;
    if (!head || previous === null) {
      stop();
      return;
    }
    if (previous === undefined) return;
    if (found && card.current) {
      card.current.scrollIntoView({ block: "end", behavior: "instant" });
      stop();
    } else if (!canContinue) stop();
  }, [stop, news.status, head, previous, canContinue, found]);

  return (
    <>
      <RequestStatus news={news} feeds={feeds} first={!after} />
      <ul className="headlines">
        {items?.map((item) => (
          <li
            key={item.id}
            ref={item.id === boundary ? card : undefined}
            data-article={item.id}
          >
            {item.id === boundary && (
              <div className="list-boundary">ここから前回の一覧</div>
            )}
            <button type="button" onClick={() => open(item)}>
              <HeadlineThumbnail
                key={item.thumbnailUrl}
                url={item.thumbnailUrl}
              />
              <span>
                <TranslatedText
                  text={item.title}
                  enabled={translate && item.language === "en"}
                />
              </span>
            </button>
            <Metadata item={item} />
          </li>
        ))}
      </ul>
      {next && (
        <NextNewsPage
          alignment={
            alignment && canContinue && head && boundary && !found
              ? { remaining: alignment.remaining - 1, stop: alignment.stop }
              : undefined
          }
          previous={found ? null : boundary}
          key={next}
          after={next}
          open={open}
          translate={translate}
        />
      )}
    </>
  );
}

function historyArticle(): Headline | undefined {
  return history.state?.rssFeedArticle ?? history.state?.basketballArticle;
}

function App() {
  const alignment = useInitialAlignment();
  const [feeds, setFeeds] = useState(subscriptions);
  const [failed, setFailed] = useState<string[]>([]);
  const [manage, setManage] = useState(() => location.hash === "#feeds");
  const reader = useMemo(() => createReader(feeds), [feeds]);
  // undefined until the first complete, non-empty list in this document.
  const [previous, setPrevious] = useState<string | null>();
  function rememberHead(id: string) {
    const key = "rss-feed-reader:list-head";
    try {
      const saved =
        localStorage.getItem(key) ??
        localStorage.getItem("basketball-news:list-head");
      localStorage.setItem(key, id);
      setPrevious(saved === id ? null : saved);
    } catch {
      setPrevious(null);
    }
  }
  const canTranslate = useTranslationAvailable();
  const [showOriginal, setShowOriginal] = useState(false);
  const [article, setArticle] = useState(historyArticle);

  useEffect(() => {
    const restore = () => {
      setArticle(historyArticle());
      setManage(location.hash === "#feeds");
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  const listPosition = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (article) window.scrollTo(0, 0);
    else if (listPosition.current !== undefined) {
      window.scrollTo(0, listPosition.current);
      listPosition.current = undefined;
    }
  }, [article]);

  function openArticle(item: Headline) {
    listPosition.current = window.scrollY;
    alignment?.stop();
    history.pushState({ rssFeedArticle: item }, "");
    setArticle(item);
  }

  return (
    <main>
      {article && <ArticleView key={article.id} item={article} />}
      <div hidden={Boolean(article)}>
        <header className="reader-header">
          <nav aria-label="メイン">
            <a href="#news" aria-current={!manage ? "page" : undefined}>
              記事一覧
            </a>
            <a href="#feeds" aria-current={manage ? "page" : undefined}>
              フィード管理
            </a>
          </nav>
          {!manage && feeds.length > 0 && (
            <LanguageControl
              original={showOriginal}
              onChange={setShowOriginal}
            />
          )}
        </header>
        {manage ? (
          <FeedManager
            feeds={feeds}
            failed={failed}
            onChange={(next) => {
              alignment?.stop();
              setFeeds(next);
              setPrevious(undefined);
              setFailed((current) =>
                current.filter((url) => next.some((f) => f.url === url)),
              );
            }}
          />
        ) : feeds.length === 0 ? (
          <section className="empty">
            <h2>購読中のフィードはありません</h2>
            <p>読みたいRSS・AtomのURLを追加すると、ここに記事が並びます。</p>
            <a href="#feeds">フィード管理を開く</a>
          </section>
        ) : (
          <ReaderContext.Provider
            value={{ reader, feeds, onFailures: setFailed }}
          >
            <NewsView
              key={reader.key}
              onHead={rememberHead}
              alignment={alignment}
              previous={previous}
              open={openArticle}
              translate={canTranslate && !showOriginal}
            />
          </ReaderContext.Provider>
        )}
      </div>
    </main>
  );
}

history.scrollRestoration = "manual";
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <TranslationProvider>
      <App />
    </TranslationProvider>,
  );
