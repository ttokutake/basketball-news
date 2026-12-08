import { expect, test } from "vitest";
import type { Headline } from "../src/news.ts";
import { pageNews } from "./news-page.ts";

test("continues after the last item even when newer headlines arrive", () => {
  const items: Headline[] = Array.from({ length: 42 }, (_, index) => ({
    id: String(index).padStart(2, "0"),
    title: String(index),
    publisher: "Fixture",
    league: "NBA",
    publishedAt: "2026-12-09T02:00:00.000Z",
    url: `https://example.com/${index}`,
  }));
  const first = pageNews(items, []);
  const second = pageNews(
    [
      ...items,
      {
        ...items[0],
        id: "newer",
        url: "https://example.com/new",
        publishedAt: "2026-12-09T03:00:00.000Z",
      },
    ],
    [],
    first.nextCursor,
  );
  const last = pageNews(items, [], second.nextCursor);
  expect([first.items.length, second.items.length, last.items.length]).toEqual([
    20, 20, 2,
  ]);
  expect(
    new Set(
      [...first.items, ...second.items, ...last.items].map((item) => item.id),
    ).size,
  ).toBe(42);
  expect(last.nextCursor).toBeUndefined();
});
