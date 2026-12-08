import type { Headline, News } from "../src/news.ts";

const pageSize = 20;

function cursor(item: Headline) {
  return `${item.publishedAt}/${item.id}`;
}

export function pageNews(
  items: Headline[],
  unavailable: string[],
  after?: string,
): News {
  const urls = new Set<string>();
  const sorted = [...items]
    .sort((left, right) => {
      const a = cursor(left);
      const b = cursor(right);
      return a === b ? 0 : a > b ? -1 : 1;
    })
    .filter((item) => {
      if (urls.has(item.url)) return false;
      urls.add(item.url);
      return true;
    });
  const start = after ? sorted.findIndex((item) => cursor(item) < after) : 0;
  const page = start < 0 ? [] : sorted.slice(start, start + pageSize);
  const last = page.at(-1);
  return {
    items: page,
    unavailable,
    nextCursor:
      last && start + pageSize < sorted.length ? cursor(last) : undefined,
  };
}
