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
    expect((await worker.fetch(request)).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    upstream.mockRestore();
  }
});

test("returns a bounded text excerpt and image URL without fetching the article or image", async () => {
  const feedUrl = "https://basketballking.jp/news/world/nba/feed";
  const articleUrl = "https://basketballking.jp/news/test-article";
  const xml = `<?xml version="1.0"?>
<!-- feed --><!-- metadata --><rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item><title>Live RSS fixture</title><link>${articleUrl}</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate><description><![CDATA[<script>evil()</script><p>RSS article</p><iframe>private</iframe><p>${"A".repeat(600)}END</p><img src="https://basketballking.jp/image.jpg">]]></description><content:encoded>FULL_CONTENT</content:encoded></item></channel></rss>`;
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
    expect(items[0].summary).toMatch(/^RSS article\nA+…$/);
    expect(items[0].summary.length).toBeLessThanOrEqual(401);
    expect(items[0].thumbnailUrl).toBe("https://basketballking.jp/image.jpg");
    expect(JSON.stringify(items)).not.toMatch(
      /<img|<script|evil|private|END|FULL_CONTENT|rssContent/,
    );
    upstream.mockClear();
    const article = await worker.fetch(
      new Request(
        `https://app.example/api/articles/${encodeURIComponent(items[0].id)}`,
      ),
    );
    expect(article.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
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

test("never fetches an arbitrary URL, including with forged Access and same-origin headers", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("unexpected"));
  try {
    for (const path of [
      "/api/feed",
      "/api/news?url=https://feeds.example.org",
      "/api/news?sources=https://feeds.example.org",
      "/api/news?sources=basket-count,basket-count",
      "/api/news?sources=basket-count&sources=basket-count",
      "/api/articles/basket-count:https%3A%2F%2F127.0.0.1%2F",
      `/api/news?after=${"a".repeat(8192)}`,
    ]) {
      const r = new Request(`https://app.example${path}`);
      expect((await worker.fetch(r)).status).toBeGreaterThanOrEqual(400);
    }
    for (const url of [
      "https://feeds.example.org/feed",
      "https://169.254.169.254/",
      "https://[::1]/",
      "https://metadata.google.internal/",
    ]) {
      const r = new Request("https://app.example/api/feed", {
        headers: {
          "Sec-Fetch-Site": "same-origin",
          "X-Feed-URL": url,
          "Cf-Access-Jwt-Assertion": "fixture",
        },
      });
      expect((await worker.fetch(Object.assign(r, { cf: {} }))).status).toBe(
        403,
      );
    }
    expect(
      (
        await worker.fetch(
          new Request("https://app.example/api/news", {
            headers: { "Sec-Fetch-Site": "cross-site" },
          }),
        )
      ).status,
    ).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("counts each fixed upstream, caps concurrency and rolls the minute budget forward after failures", async () => {
  vi.resetModules();
  const isolated = (await import("./worker")).default;
  vi.useFakeTimers({ toFake: ["Date"] });
  const upstream = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(null, { status: 530 }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const request = () =>
    isolated.fetch(
      new Request("https://app.example/api/news", {
        headers: {
          Cookie: "dummy",
          Authorization: "dummy",
          "Cf-Access-Jwt-Assertion": "fixture",
        },
      }),
    );
  try {
    for (let i = 0; i < 31; i++) {
      const bad = new Request("https://app.example/api/news?sources=unknown");
      expect((await isolated.fetch(bad)).status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
    const first = request();
    expect((await request()).status).toBe(429);
    expect((await first).status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(5);
    for (const [url, init] of upstream.mock.calls) {
      expect(String(url)).toMatch(
        /^https:\/\/(basketballking\.jp|basket-count\.com|www\.cbssports\.com)\//,
      );
      expect(init).toMatchObject({
        method: "GET",
        credentials: "omit",
        redirect: "manual",
        signal: expect.any(AbortSignal),
      });
      expect(Object.keys(init?.headers ?? {})).toEqual(["Accept"]);
    }
    for (let i = 0; i < 5; i++) expect((await request()).status).toBe(502);
    const limited = await request();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect(upstream).toHaveBeenCalledTimes(30);
    vi.setSystemTime(Date.now() + 60_001);
    expect((await request()).status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(35);
  } finally {
    vi.useRealTimers();
    upstream.mockRestore();
    warn.mockRestore();
  }
});
