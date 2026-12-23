import { expect, test, vi } from "vitest";
import worker from "./worker";

test("rejects unsupported methods without reaching upstream", async () => {
  const upstream = vi.spyOn(globalThis, "fetch");
  try {
    const url = "https://app.example/api/news";
    const write = await worker.fetch(new Request(url, { method: "POST" }));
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
    expect((await worker.fetch(request)).status).toBe(403);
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
    const list = await worker.fetch(
      new Request("https://app.example/api/news"),
    );
    expect(upstream).toHaveBeenCalledTimes(5);
    expect(upstream.mock.calls.map(([url]) => String(url))).not.toContain(
      "https://www.theguardian.com/sport/nba/rss",
    );
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("private, no-store");
    const { items, unavailableIds } = await list.json();
    expect(unavailableIds).toContain("basketballking-b-league");
    expect(unavailableIds).not.toContain("basketballking-nba");
    upstream.mockClear();
    const selected = await worker.fetch(
      new Request("https://app.example/api/news?sources=basketballking-nba"),
    );
    expect((await selected.json()).items).toEqual(items);
    expect(upstream).toHaveBeenCalledExactlyOnceWith(
      feedUrl,
      expect.anything(),
    );
    expect(items).toHaveLength(1);
    expect(items[0].url).toBe(articleUrl);
    const article = await worker.fetch(
      new Request(
        `https://app.example/api/articles/${encodeURIComponent(items[0].id)}`,
      ),
    );
    expect(await article.json()).toEqual({ rssContent: "<p>RSS article</p>" });
    expect(upstream.mock.calls.some(([url]) => url === articleUrl)).toBe(false);
  } finally {
    upstream.mockRestore();
  }
});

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

test("lists both leagues from the five active feeds only", async () => {
  const feeds = new Map([
    ["https://basketballking.jp/feed", "https://basketballking.jp/news/1"],
    [
      "https://basketballking.jp/news/world/nba/feed",
      "https://basketballking.jp/news/2",
    ],
    [
      "https://basket-count.com/category/b-league/feed",
      "https://basket-count.com/article/detail/1",
    ],
    [
      "https://basket-count.com/category/nba-nba/feed",
      "https://basket-count.com/article/detail/2",
    ],
    [
      "https://www.cbssports.com/rss/headlines/nba/",
      "https://www.cbssports.com/nba/news/game/",
    ],
  ]);
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url) => {
      const link = feeds.get(String(url));
      if (!link) throw new Error("Unexpected feed");
      const category =
        String(url) === "https://basketballking.jp/feed"
          ? "<category>B.ONE</category>"
          : "";
      return new Response(
        `<rss><channel><item><title>Game</title><link>${link}</link>${category}<pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate></item></channel></rss>`,
        { headers: { "content-type": "application/rss+xml" } },
      );
    });
  try {
    const response = await worker.fetch(
      new Request("https://app.example/api/news"),
    );
    expect(response.status).toBe(200);
    const { items, unavailable } = await response.json();
    expect(unavailable).toEqual([]);
    expect(upstream.mock.calls.map(([url]) => String(url)).sort()).toEqual(
      [...feeds.keys()].sort(),
    );
    expect(items.map((item: { league: string }) => item.league).sort()).toEqual(
      ["Bリーグ", "Bリーグ", "NBA", "NBA", "NBA"],
    );
  } finally {
    upstream.mockRestore();
  }
});
