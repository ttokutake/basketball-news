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
import { sources } from "../server/sources";
import { loadCached } from "./cache";
import { FeedManager } from "./FeedManager";
import {
  ARTICLE_TTL,
  type Article,
  type Headline,
  NEWS_TTL,
  type News,
} from "./news";
import { decodeArticle } from "./rss-content";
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

function useResource<T>(
  url: string,
  ttl: number,
  canCache?: (value: T) => boolean,
  decode?: (value: T) => T,
  refreshOnMount = false,
  load?: (retry: boolean) => Promise<T>,
) {
  const [value, setValue] = useState<T>();
  const [status, setStatus] = useState<
    "loading" | "updating" | "ready" | "error" | "source-only"
  >("loading");
  const [attempt, setAttempt] = useState(0);

  const refresh = useRef(refreshOnMount);
  useEffect(() => {
    let active = true;
    loadCached<T>(
      url,
      ttl,
      async () => {
        if (load) return load(attempt > 0);
        const response = await fetch(url, { cache: "no-store" });
        if (response.status === 403) throw new Error("source-only");
        if (!response.ok) throw new Error("News request failed");
        const data: T = await response.json();
        return decode ? decode(data) : data;
      },
      (data, state) => {
        if (active) {
          setValue(data);
          setStatus(state === "stale" ? "updating" : "ready");
        }
      },
      canCache,
      refresh.current || attempt > 0,
    ).catch((error: unknown) => {
      if (active)
        setStatus(
          error instanceof Error && error.message === "source-only"
            ? "source-only"
            : "error",
        );
    });
    return () => {
      active = false;
    };
  }, [url, ttl, attempt, canCache, decode, load]);

  return {
    value,
    status,
    retry: () => {
      setStatus(value ? "updating" : "loading");
      setAttempt(attempt + 1);
    },
  };
}

function RequestStatus({
  status,
  retry,
}: {
  status: string;
  retry: () => void;
}) {
  if (status === "ready") return null;
  if (status === "source-only")
    return <p role="status">記事の本文は配信元で読めます。</p>;
  if (status === "error") {
    return (
      <p role="status">
        取得できませんでした。{" "}
        <button type="button" onClick={retry}>
          再試行
        </button>
      </p>
    );
  }
  return (
    <p role="status">{status === "loading" ? "読み込み中…" : "更新中…"}</p>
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

const defaultArticleImage = {
  url: "/images/demo-basketball.png",
  alt: "バスケットボールのイメージ画像",
};

function ArticleImage({
  image,
  optional,
}: {
  image: NonNullable<Article["image"]>;
  optional?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (failed && optional) return null;
  const selected = failed ? defaultArticleImage : image;
  return (
    <img
      className="article-image"
      src={selected.url}
      alt={selected.alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function HeadlineThumbnail({
  url,
  optional,
}: {
  url?: string;
  optional?: boolean;
}) {
  const slot = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = slot.current;
    if (!element) return;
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
  }, []);

  if (optional && (failed || !url)) return null;
  const src = failed
    ? defaultArticleImage.url
    : (url ?? defaultArticleImage.url);
  return (
    <span className="headline-thumbnail" ref={slot} aria-hidden="true">
      {visible && (
        <img
          src={src}
          loading="lazy"
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

function LocalArticle({ item }: { item: Headline }) {
  const article = useResource<Article>(
    `/api/articles/${encodeURIComponent(item.id)}`,
    ARTICLE_TTL,
    undefined,
    decodeArticle,
  );
  return <ArticleView item={item} article={article} />;
}

function hasFeedDetail(item: Headline) {
  return item.summary !== undefined || item.external === true;
}

function ArticleView({
  item,
  article,
}: {
  item: Headline;
  article?: ReturnType<typeof useResource<Article>>;
}) {
  const [showOriginal, setShowOriginal] = useState(false);
  const canTranslate = useTranslationAvailable() && item.language === "en";
  const translate = canTranslate && !showOriginal;
  const paragraphs =
    article?.value?.paragraphs ??
    item.summary?.split("\n").filter(Boolean) ??
    [];
  const image =
    article?.value?.image ??
    (article?.status === "loading"
      ? undefined
      : item.thumbnailUrl
        ? { url: item.thumbnailUrl, alt: "" }
        : article
          ? defaultArticleImage
          : undefined);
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
      {article && <RequestStatus {...article} />}
      {article?.value?.author && (
        <p className="metadata">著者 {article.value.author}</p>
      )}
      {(article?.value?.fromRss || (!article && paragraphs.length > 0)) && (
        <p className="metadata">RSS配信分を表示しています。</p>
      )}
      {image && (
        <ArticleImage key={image.url} image={image} optional={!article} />
      )}
      {!article && !paragraphs.length && <p>本文は配信元でご覧ください。</p>}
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
  const url = after
    ? `/api/news?after=${encodeURIComponent(after)}`
    : "/api/news";
  const context = useContext(ReaderContext);
  const reader = context?.reader;
  const onFailures = context?.onFailures;
  const load = useMemo(
    () => (reader ? (retry: boolean) => reader.load(after, retry) : undefined),
    [reader, after],
  );
  const news = useResource<News>(
    reader ? reader.key + url : url,
    NEWS_TTL,
    isComplete,
    undefined,
    !after && previous === undefined,
    load,
  );
  useEffect(() => {
    if (after || !onFailures) return;
    if (news.status === "error")
      onFailures(context?.feeds.map((f) => f.url) ?? []);
    else if (news.status === "ready" && news.value) {
      const { unavailable, unavailableIds } = news.value;
      onFailures(
        reader
          ? unavailable
          : sources
              .filter(
                (s) =>
                  unavailableIds?.includes(s.id) ??
                  unavailable.includes(s.publisher),
              )
              .map((s) => s.feedUrl),
      );
    }
  }, [after, onFailures, news.status, news.value, reader, context?.feeds]);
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
      <RequestStatus {...news} />
      {(!after || !reader) && Boolean(news.value?.unavailable.length) && (
        <p role="status">
          取得できなかった配信元{" "}
          {news.value?.unavailable
            .map(
              (name) =>
                context?.feeds.find((f) => f.url === name)?.title ?? name,
            )
            .join("、")}{" "}
          <button type="button" onClick={news.retry}>
            再試行
          </button>
        </p>
      )}
      {!after && items?.length === 0 && <p>表示できる記事はありません。</p>}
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
              {(item.thumbnailUrl || !hasFeedDetail(item)) && (
                <HeadlineThumbnail
                  key={item.thumbnailUrl}
                  url={item.thumbnailUrl}
                  optional={hasFeedDetail(item)}
                />
              )}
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
      {article &&
        (hasFeedDetail(article) ? (
          <ArticleView key={article.id} item={article} />
        ) : (
          <LocalArticle key={article.id} item={article} />
        ))}
      <div hidden={Boolean(article)}>
        <header className="reader-header">
          <nav aria-label="メイン">
            <a href="#news" aria-current={!manage ? "page" : undefined}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M7 9h10M7 13h10M7 17h6" />
              </svg>
              記事一覧
            </a>
            <a href="#feeds" aria-current={manage ? "page" : undefined}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="5" cy="19" r="1.5" fill="currentColor" />
                <path d="M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16" />
              </svg>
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
              key={reader?.key ?? "default"}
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
