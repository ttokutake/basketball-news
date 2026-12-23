import { pageNews } from "../server/news-page";
import { sources } from "../server/sources";
import {
  BrowserNetworkError,
  type FeedResult,
  feedUrl,
  readFeed,
} from "./feed";
import { NEWS_TTL, type News } from "./news";

export type Subscription = { url: string; title: string };
export const basketball = sources.map((s) => ({
  url: s.feedUrl,
  title: `${s.publisher} · ${s.league}`,
}));
export const storageKey = "basketball-news:subscriptions:v1";
export const maxFeeds = 20;

export function subscriptions(): Subscription[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw === null) return basketball;
    const data: unknown = JSON.parse(raw);
    if (
      Array.isArray(data) &&
      data.length <= maxFeeds &&
      data.every(
        (f) =>
          typeof f?.title === "string" &&
          f.title.length <= 100 &&
          feedUrl(f.url) === f.url,
      ) &&
      new Set(data.map((f) => f.url)).size === data.length
    )
      return data;
  } catch {
    // A blocked store must not prevent reading existing headlines.
  }
  return basketball;
}

const recent = new Map<string, { time: number; result: FeedResult }>();

export async function subscribe(url: string) {
  const known = basketball.find((s) => s.url === url);
  if (known) return known;
  const { title } = await loadFeed(url, true);
  return { url, title };
}

async function loadFeed(url: string, refresh = false) {
  const saved = recent.get(url);
  if (!refresh && saved && Date.now() - saved.time < NEWS_TTL)
    return saved.result;
  let result: FeedResult;
  try {
    result = await readFeed(url, true);
  } catch (error) {
    if (!(error instanceof BrowserNetworkError)) throw error;
    // Browsers signal a CORS/network failure without exposing an HTTP status.
    const response = await fetch("/api/feed", {
      headers: { "X-Feed-URL": url },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
    if (
      !response.ok ||
      !response.headers.get("content-type")?.startsWith("application/json")
    )
      throw new Error("Relay unavailable");
    result = await response.json();
  }
  if (recent.size >= maxFeeds)
    recent.delete(recent.keys().next().value as string);
  recent.set(url, { result, time: Date.now() });
  return result;
}

async function combined(feeds: Subscription[], retry: boolean): Promise<News> {
  const selected = sources.filter((s) =>
    feeds.some((f) => f.url === s.feedUrl),
  );
  const others = feeds.filter(
    (f) => !selected.some((s) => s.feedUrl === f.url),
  );
  const items: News["items"] = [];
  const unavailable: string[] = [];
  async function recommended() {
    if (!selected.length) return;
    try {
      const ids = selected.map((s) => s.id).join(",");
      const response = await fetch(`/api/news?sources=${ids}`, {
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Unavailable");
      const data: News = await response.json();
      items.push(...data.items);
      for (const id of data.unavailableIds ?? []) {
        const source = selected.find((s) => s.id === id);
        if (source) unavailable.push(source.feedUrl);
      }
    } catch {
      unavailable.push(...selected.map((s) => s.feedUrl));
    }
  }
  let index = 0;
  async function next() {
    while (index < others.length) {
      const feed = others[index++];
      try {
        items.push(...(await loadFeed(feed.url, retry)).items);
      } catch {
        unavailable.push(feed.url);
      }
    }
  }
  await Promise.all([recommended(), next(), next(), next()]);
  if (unavailable.length === feeds.length) throw new Error("Feeds unavailable");
  return { items, unavailable };
}

export function createReader(feeds: Subscription[]) {
  // Preserve existing cache keys, cursors and article IDs for the original set.
  const urls = feeds.map((f) => f.url).sort();
  if (
    feeds.length === basketball.length &&
    basketball.every((s) => urls.includes(s.url))
  )
    return;
  let snapshot: Promise<News> | undefined;
  return {
    key: JSON.stringify(urls),
    async load(after?: string, retry = false) {
      if (!after || !snapshot) snapshot = combined(feeds, retry);
      const { items, unavailable } = await snapshot;
      return pageNews(items, unavailable, after);
    },
  };
}

export function saveSubscriptions(feeds: Subscription[]) {
  localStorage.setItem(storageKey, JSON.stringify(feeds));
  for (const url of recent.keys())
    if (!feeds.some((f) => f.url === url)) recent.delete(url);
}
