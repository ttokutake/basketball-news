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

test.each([
  [null, "0", "challenge", "absent", "zero", true],
  ["", "00", "unknown-marker", "empty", "zero", false],
  ["private response text", "21", "", "nonempty", "positive", false],
  ["read-error", "invalid", "", "read-error", "unknown", false],
] as const)(
  "classifies Guardian 406 without logging upstream text (%s)",
  async (content, length, marker, state, declared, challenge) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.stubGlobal("fetch", async (url: string) => {
        if (url !== "https://www.theguardian.com/sport/nba/rss")
          return new Response("<rss><channel></channel></rss>", {
            headers: { "content-type": "application/rss+xml" },
          });
        const body =
          content === "read-error"
            ? new ReadableStream({
                start(controller) {
                  controller.error(new Error("private error"));
                },
              })
            : content;
        return new Response(body, {
          status: 406,
          headers: {
            "content-type": "text/html",
            "content-length": length,
            "cf-mitigated": marker,
          },
        });
      });
      await rssApi("/api/news");
      expect(
        warn.mock.calls.filter(
          ([, fields]) => fields?.source === "guardian-nba",
        ),
      ).toEqual([
        [
          "RSS feed unavailable",
          {
            source: "guardian-nba",
            reason: `HTTP 406 (unexpected upstream response, format: html) (body=${state}, declared=${declared}, challengeMarker=${challenge})`,
          },
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  },
);
