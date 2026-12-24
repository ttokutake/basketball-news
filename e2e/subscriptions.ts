import type { Page } from "@playwright/test";
import { sources } from "../server/sources";
import { storageKey } from "../src/subscriptions";

export const savedFeeds = sources.map((s) => ({
  url: s.feedUrl,
  title: `${s.publisher} · ${s.league}`,
}));

export function withSavedFeeds(page: Page) {
  return page.addInitScript(
    ({ key, feeds }) => {
      if (localStorage.getItem(key) === null)
        localStorage.setItem(key, JSON.stringify(feeds));
    },
    { key: storageKey, feeds: savedFeeds },
  );
}
