import { afterEach, expect, test, vi } from "vitest";
import { rssApi } from "./rss-api";

afterEach(() => vi.unstubAllGlobals());

test("reads only the requested RSS item and prefers its encoded content", async () => {
  const body =
    '<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item><title>試合結果</title><link>https://basketballking.jp/news/1</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate><category>国内</category><category>Bリーグ</category><description>概要</description><content:encoded><![CDATA[<p>試合の本文</p>]]></content:encoded></item></channel></rss>';
  const fetch = vi.fn(
    async () =>
      new Response(body, {
        headers: { "content-type": "application/rss+xml" },
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const response = await rssApi(
    `/api/articles/${encodeURIComponent("basketballking-b-league:https://basketballking.jp/news/1")}`,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ rssContent: "<p>試合の本文</p>" });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "https://basketballking.jp/feed",
    expect.objectContaining({
      headers: { Accept: expect.stringContaining("application/rss+xml") },
      redirect: "manual",
    }),
  );
});

test("reads SWEETDAYS article text from the Japanese feed and rejects retired IDs before fetching", async () => {
  const url = "https://nba-sweetdays.com/2026/12/13/post-204144/";
  const xml = `<rss><channel><item><title>NBAニュース</title><link>${url}</link><pubDate>Sun, 13 Dec 2026 02:00:00 GMT</pubDate><description><![CDATA[<p>試合結果</p>]]></description></item></channel></rss>`;
  const fetch = vi.fn(
    async () =>
      new Response(xml, { headers: { "content-type": "application/rss+xml" } }),
  );
  vi.stubGlobal("fetch", fetch);
  for (const id of [
    "yahoo-sports-nba",
    "realgm-nba",
    "hoops-rumors",
    "guardian-nba",
  ]) {
    expect(
      (await rssApi("/api/articles/" + encodeURIComponent(id + ":" + url)))
        .status,
    ).toBe(403);
  }
  expect(fetch).not.toHaveBeenCalled();
  const article = await rssApi(
    "/api/articles/" + encodeURIComponent("nba-sweetdays:" + url),
  );
  expect(await article.json()).toEqual({ rssContent: "<p>試合結果</p>" });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "https://nba-sweetdays.com/feed/",
    expect.anything(),
  );
});

test.each([
  ["", undefined, "empty", "absent"],
  ["  ", "identity", "blank", "identity"],
  [
    " <!DOCTYPE html><html>private",
    "GZip",
    "html-like",
    "gzip, declaration=false, pi=false, doctype=true, root=unknown",
  ],
  [
    "<feed/>",
    "br",
    "other-markup",
    "br, declaration=false, pi=false, doctype=false, root=other",
  ],
  [
    '\uFEFF<?xml version="1.0"?><!-- private --><?test secret?><rss version="2.0">',
    undefined,
    "other-markup",
    "absent, declaration=true, pi=true, doctype=false, root=rss",
  ],
  [
    '<!DOCTYPE rss SYSTEM "https://invalid.example/private"><rss>',
    undefined,
    "other-markup",
    "absent, declaration=false, pi=false, doctype=true, root=unknown",
  ],
  [
    '<a:feed xmlns:a="http://www.w3.org/2005/Atom">',
    undefined,
    "other-markup",
    "absent, declaration=false, pi=false, doctype=false, root=atom",
  ],
  [
    '<x:RDF xmlns:x="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    undefined,
    "other-markup",
    "absent, declaration=false, pi=false, doctype=false, root=rdf",
  ],
  [
    "<!--hidden--><html>",
    undefined,
    "other-markup",
    "absent, declaration=false, pi=false, doctype=false, root=html",
  ],
  [
    "<unbound:feed/>",
    undefined,
    "other-markup",
    "absent, declaration=false, pi=false, doctype=false, root=unknown",
  ],
  [
    "<!--" + "x".repeat(2048) + "--><html>",
    undefined,
    "other-markup",
    "absent, declaration=false, pi=false, doctype=false, root=unknown",
  ],
  ["private", "private-header", "other", "other"],
  [new Uint8Array([31, 139]), "gzip", "gzip-prefix", "gzip"],
] as const)(
  "classifies SWEETDAYS failure %#",
  async (input, header, kind, encoding) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.stubGlobal("fetch", async (url: string) => {
        const headers = new Headers({ "content-type": "application/rss+xml" });
        if (url !== "https://nba-sweetdays.com/feed/")
          return new Response("<feed/>", { headers });
        if (header) headers.set("content-encoding", header);
        const body =
          typeof input === "string"
            ? input
            : new ReadableStream({
                start(controller) {
                  for (const byte of input)
                    controller.enqueue(Uint8Array.of(byte));
                  controller.close();
                },
              });
        return new Response(body, { headers });
      });
      await rssApi("/api/news");
      expect(warn).toHaveBeenCalledTimes(6);
      expect(warn).toHaveBeenCalledWith("RSS feed unavailable", {
        source: "nba-sweetdays",
        reason: `Expected an RSS document (body=${kind}, encoding=${encoding})`,
      });
      expect(warn).toHaveBeenCalledWith("RSS feed unavailable", {
        source: "basket-count",
        reason: "Expected an RSS document",
      });
    } finally {
      warn.mockRestore();
    }
  },
);
