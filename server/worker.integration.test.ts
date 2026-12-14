import { expect, test, vi } from "vitest";
import worker from "./worker";

test("serves demo API without reaching upstream and rejects unsupported methods", async () => {
  const upstream = vi.spyOn(globalThis, "fetch");
  try {
    const url = "https://app.example/api/news";
    const env = { DEMO_MODE: "true" };
    const response = await worker.fetch(new Request(url), env);
    expect(response.status).toBe(200);
    expect((await response.json()).items).toHaveLength(2);

    const write = await worker.fetch(new Request(url, { method: "POST" }), env);
    expect(write.status).toBe(405);
    expect(write.headers.get("allow")).toBe("GET");
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    upstream.mockRestore();
  }
});

test("rejects article IDs from an unknown source", async () => {
  const encodedId = encodeURIComponent(
    "guardian-nba:https://www.theguardian.com/sport/old-article",
  );
  const request = new Request(`https://app.example/api/articles/${encodedId}`);
  const upstream = vi.spyOn(globalThis, "fetch");
  try {
    expect((await worker.fetch(request, {})).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    upstream.mockRestore();
  }
});

test("serves hosted RSS headlines and their article content", async () => {
  const feedUrl = "https://basketballking.jp/news/world/nba/feed";
  const articleUrl = "https://basketballking.jp/news/test-article";
  const xml = `<?xml version="1.0"?>
<!-- feed --><!-- metadata --><rss><channel><item><title>Live RSS fixture</title><link>${articleUrl}</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate><description><![CDATA[<p>RSS article</p>]]></description></item></channel></rss>`;
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url) =>
      String(url) === feedUrl
        ? new Response(xml, {
            headers: { "content-type": "application/rss+xml" },
          })
        : new Response(null, { status: 503 }),
    );
  try {
    const env = { DEMO_MODE: "false" };
    const list = await worker.fetch(
      new Request("https://app.example/api/news"),
      env,
    );
    expect(upstream).toHaveBeenCalledTimes(6);
    expect(upstream.mock.calls.map(([url]) => String(url))).not.toContain(
      "https://www.theguardian.com/sport/nba/rss",
    );
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("private, no-store");
    const { items } = await list.json();
    expect(items).toHaveLength(1);
    expect(items[0].url).toBe(articleUrl);
    const article = await worker.fetch(
      new Request(
        `https://app.example/api/articles/${encodeURIComponent(items[0].id)}`,
      ),
      env,
    );
    expect(await article.json()).toEqual({ rssContent: "<p>RSS article</p>" });
    expect(upstream.mock.calls.some(([url]) => url === articleUrl)).toBe(false);
  } finally {
    upstream.mockRestore();
  }
});

test.each([false, true])(
  "names the affected league for a publisher with two feeds (NBA also fails: %s)",
  async (nbaAlsoFails) => {
    const kingNbaFeed = "https://basketballking.jp/news/world/nba/feed";
    const countBLeagueFeed = "https://basket-count.com/category/b-league/feed";
    const countNbaFeed = "https://basket-count.com/category/nba-nba/feed";
    const kingArticle = "https://basketballking.jp/news/fixture";
    const countArticle = "https://basket-count.com/article/detail/123";
    const available = new Map([
      [countBLeagueFeed, countArticle],
      [countNbaFeed, countArticle],
    ]);
    if (!nbaAlsoFails) available.set(kingNbaFeed, kingArticle);
    const upstream = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) => {
        const article = available.get(String(url));
        if (!article) return new Response(null, { status: 503 });
        const xml = `<rss><channel><item><title>Fixture</title><link>${article}</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate></item></channel></rss>`;
        return new Response(xml, {
          headers: { "content-type": "application/rss+xml" },
        });
      });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await worker.fetch(
        new Request("https://app.example/api/news"),
        { DEMO_MODE: "false" },
      );
      expect(result.status).toBe(200);
      const { items, unavailable } = await result.json();
      expect(items.map((item: { url: string }) => item.url).sort()).toEqual(
        nbaAlsoFails ? [countArticle] : [kingArticle, countArticle].sort(),
      );
      expect(unavailable).toEqual([
        "バスケットボールキング（Bリーグ）",
        ...(nbaAlsoFails ? ["バスケットボールキング（NBA）"] : []),
        "CBS Sports",
        "NBA SWEETDAYS",
      ]);
      expect(upstream).toHaveBeenCalledTimes(6);
    } finally {
      upstream.mockRestore();
      warn.mockRestore();
    }
  },
);

test("does not follow feed redirects in the Worker", async () => {
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => {
      return new Response("Redirect", {
        status: 302,
        headers: {
          location: "https://elsewhere.example/feed",
          "content-type": "application/rss+xml",
        },
      });
    });
  try {
    const reply = await worker.fetch(
      new Request("https://app.example/api/news"),
      {},
    );
    expect(reply.status).toBe(502);
    expect(upstream).toHaveBeenCalled();
    for (const [, init] of upstream.mock.calls)
      expect(init?.redirect).toBe("manual");
    expect(
      upstream.mock.calls.some(([url]) =>
        String(url).includes("elsewhere.example"),
      ),
    ).toBe(false);
  } finally {
    upstream.mockRestore();
  }
});
