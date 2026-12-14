import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { loadCached } from "./cache";
import {
  ARTICLE_TTL,
  type Article,
  type Headline,
  NEWS_TTL,
  type News,
} from "./news";
import { decodeArticle } from "./rss-content";
import {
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
) {
  const [value, setValue] = useState<T>();
  const [status, setStatus] = useState<
    "loading" | "updating" | "ready" | "error" | "source-only"
  >("loading");
  const [attempt, setAttempt] = useState(refreshOnMount ? 1 : 0);

  useEffect(() => {
    let active = true;
    loadCached<T>(
      url,
      ttl,
      async () => {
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
      attempt > 0,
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
  }, [url, ttl, attempt, canCache, decode]);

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
    return <p role="status">この配信元の記事本文は原文リンクから読めます。</p>;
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
      <time dateTime={item.publishedAt}>
        {date.format(new Date(item.publishedAt))}
      </time>
    </p>
  );
}

const defaultArticleImage = {
  url: "/images/demo-basketball.png",
  alt: "バスケットボールのイメージ画像",
};

function ArticleImage({ image }: { image: NonNullable<Article["image"]> }) {
  const [failed, setFailed] = useState(false);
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

function HeadlineThumbnail({ url }: { url?: string }) {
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

  const src = failed
    ? defaultArticleImage.url
    : (url ?? defaultArticleImage.url);
  return (
    <span className="headline-thumbnail" ref={slot} aria-hidden="true">
      {visible && (
        <img
          src={src}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

function TranslationToggle({
  showOriginal,
  onToggle,
}: {
  showOriginal: boolean;
  onToggle: () => void;
}) {
  return (
    <button type="button" onClick={onToggle}>
      {showOriginal ? "日本語で表示" : "原文を表示"}
    </button>
  );
}

function ArticleView({ item }: { item: Headline }) {
  const [showOriginal, setShowOriginal] = useState(false);
  const canTranslate = useTranslationAvailable() && item.language === "en";
  const translate = canTranslate && !showOriginal;
  const article = useResource<Article>(
    `/api/articles/${encodeURIComponent(item.id)}`,
    ARTICLE_TTL,
    undefined,
    decodeArticle,
  );
  const image =
    article.value?.image ??
    (article.status === "loading"
      ? undefined
      : item.thumbnailUrl
        ? { url: item.thumbnailUrl, alt: "" }
        : defaultArticleImage);
  return (
    <article>
      <h2>
        <TranslatedText text={item.title} enabled={translate} />
      </h2>
      {canTranslate && (
        <TranslationToggle
          showOriginal={showOriginal}
          onToggle={() => setShowOriginal((original) => !original)}
        />
      )}
      <Metadata item={item} />
      <RequestStatus {...article} />
      {article.value?.author && (
        <p className="metadata">著者 {article.value.author}</p>
      )}
      {article.value?.fromRss && (
        <p className="metadata">RSS配信分を表示しています。</p>
      )}
      {image && <ArticleImage key={image.url} image={image} />}
      {article.value?.paragraphs.map((paragraph, index, paragraphs) => (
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
        <a href={item.url}>原文を読む</a>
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
  const news = useResource<News>(
    url,
    NEWS_TTL,
    isComplete,
    undefined,
    !after && previous === undefined,
  );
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
      const element = card.current;
      // When only a few headlines arrived, leave space above them instead
      // of filling the bottom of the viewport with older articles.
      const gap = window.innerHeight - element.getBoundingClientRect().bottom;
      if (gap > 0 && element.parentElement)
        element.parentElement.style.paddingTop = `${gap}px`;
      element.scrollIntoView({ block: "end", behavior: "instant" });
      stop();
    } else if (!canContinue) stop();
  }, [stop, news.status, head, previous, canContinue, found]);

  return (
    <>
      <RequestStatus {...news} />
      {Boolean(news.value?.unavailable.length) && (
        <p role="status">
          取得できなかった配信元 {news.value?.unavailable.join("、")}{" "}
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

function App() {
  const alignment = useInitialAlignment();
  // undefined until the first complete, non-empty list in this document.
  const [previous, setPrevious] = useState<string | null>();
  function rememberHead(id: string) {
    const key = "basketball-news:list-head";
    try {
      const saved = localStorage.getItem(key);
      localStorage.setItem(key, id);
      setPrevious(saved === id ? null : saved);
    } catch {
      setPrevious(null);
    }
  }
  const canTranslate = useTranslationAvailable();
  const [showOriginal, setShowOriginal] = useState(false);
  const [article, setArticle] = useState<Headline | undefined>(
    () => history.state?.basketballArticle,
  );

  useEffect(() => {
    const restore = () => setArticle(history.state?.basketballArticle);
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  function openArticle(item: Headline) {
    alignment?.stop();
    history.pushState({ basketballArticle: item }, "");
    setArticle(item);
  }

  return (
    <main>
      {article ? (
        <ArticleView key={article.id} item={article} />
      ) : (
        <>
          {canTranslate && (
            <TranslationToggle
              showOriginal={showOriginal}
              onToggle={() => setShowOriginal((original) => !original)}
            />
          )}

          <NewsView
            onHead={rememberHead}
            alignment={alignment}
            previous={previous}
            open={openArticle}
            translate={canTranslate && !showOriginal}
          />
        </>
      )}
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
