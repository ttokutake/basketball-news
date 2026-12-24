import { pageNews } from "../server/news-page";
import { sources } from "../server/sources";
import { type FeedResult, feedUrl, readFeed } from "./feed";
import { NEWS_TTL, type News } from "./news";

export type Subscription = { url: string; title: string };
export const storageKey = "rss-feed-reader:subscriptions:v1";
export const maxFeeds = 20;

export function subscriptions(): Subscription[] {
  try {
    // A saved empty array also takes priority over pre-rename subscriptions.
    const raw =
      localStorage.getItem(storageKey) ??
      localStorage.getItem("basketball-news:subscriptions:v1");
    if (raw === null) return [];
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
    // Never infer subscriptions from missing or unreadable storage.
  }
  return [];
}

const recent = new Map<string, { time: number; result: FeedResult }>();

export async function subscribe(url: string) {
  const known = sources.find((s) => s.feedUrl === url);
  if (known) return { url, title: `${known.publisher} · ${known.league}` };
  const { title } = await loadFeed(url, true);
  return { url, title };
}

async function loadFeed(url: string, refresh = false) {
  const saved = recent.get(url);
  if (!refresh && saved && Date.now() - saved.time < NEWS_TTL)
    return saved.result;
  const result = await readFeed(url);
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
  async function loadSources() {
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
  await Promise.all([loadSources(), next(), next(), next()]);
  if (unavailable.length === feeds.length) throw new Error("Feeds unavailable");
  return { items, unavailable };
}

export function createReader(feeds: Subscription[]) {
  // Preserve existing cache keys, cursors and article IDs for the original set.
  const urls = feeds.map((f) => f.url).sort();
  if (
    feeds.length === sources.length &&
    sources.every((s) => urls.includes(s.feedUrl))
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
