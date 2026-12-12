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
