import type { Page } from "@playwright/test";
import { sources } from "../server/sources";
import type { Headline } from "../src/news";
import { type Subscription, storageKey } from "../src/subscriptions";
export const thumbnail = {
  contentType: "image/svg+xml",
  body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"><rect width="120" height="90" fill="#6495ed"/></svg>',
};
export const savedFeeds = sources.map((s) => ({
  url: s.feedUrl,
  title: `${s.publisher} · ${s.league}`,
}));
export async function withSavedFeeds(
  page: Page,
  feeds: Subscription[] = savedFeeds,
) {
  for (const f of feeds) await page.route(f.url, (route) => route.abort());
  await page.addInitScript(
    ({ key, feeds }) => {
      if (localStorage.getItem(key) === null)
        localStorage.setItem(key, JSON.stringify(feeds));
    },
    { key: storageKey, feeds },
  );
}
export function ordered(items: Headline[]) {
  return {
    title: "News",
    items: items.map((item, index) => ({
      ...item,
      publishedAt: new Date(Date.UTC(2026, 11, 9, 2, 0, -index)).toISOString(),
    })),
  };
}
