import { expect, test } from "vitest";
import { demo } from "./demo";
import { allowsArticle, parseFeed, type Source } from "./rss";
import { sources } from "./sources";

const source: Source = {
  id: "test",
  league: "NBA",
  publisher: "Test NBA",
  feedUrl: "https://example.com/feed",
  articleOrigin: "https://example.com",
  articlePathPrefix: "/articles/",
};

test("normalizes RSS and filters invalid URLs and dates", () => {
  const xml =
    "<rss><channel>" +
    [
      "<item><title><![CDATA[Game   report]]></title><link>https://example.com/articles/1#body</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate><source>Local News</source></item>",
      "<item><title>Good report</title><link>https://example.com/articles/2</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate></item>",
      "<item><title>Bad date</title><pubDate>undated</pubDate></item>",
      "<item><title>Bad URL</title><link>not a URL</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate></item>",
      "<item><title>Outside</title><link>https://other.example.com/articles/1</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate></item>",
    ].join("") +
    "</channel></rss>";
  expect(parseFeed(xml, source)).toEqual([
    {
      id: "test:https://example.com/articles/1",
      league: "NBA",
      title: "Game report",
      publisher: "Local News",
      publishedAt: "2026-12-09T02:00:00.000Z",
      url: "https://example.com/articles/1",
    },
    {
      id: "test:https://example.com/articles/2",
      league: "NBA",
      title: "Good report",
      publisher: "Test NBA",
      publishedAt: "2026-12-09T02:00:00.000Z",
      url: "https://example.com/articles/2",
    },
  ]);
  expect(
    allowsArticle(source, new URL("https://user@example.com/articles/1")),
  ).toBe(false);
  expect(allowsArticle(source, new URL("https://example.com/help"))).toBe(
    false,
  );
  expect(allowsArticle(source, new URL("http://example.com/articles/1"))).toBe(
    false,
  );
});

test.each(["共同通信", "Kyodo News"])(
  "keeps articles credited to %s",
  (credit) => {
    const entries = ["source", "author", "dc:creator"].map(
      (tag, index) =>
        `<item><title>Report</title><link>https://example.com/articles/${index}</link>
      <pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate><description>Body</description>
      <${tag}>${credit}</${tag}></item>`,
    );
    const xml = `<rss xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>${entries.join("")}</channel></rss>`;
    const authors: (string | undefined)[] = [];
    const items = parseFeed(xml, source, (_, _body, author) =>
      authors.push(author),
    );
    expect(items.map((item) => item.publisher)).toEqual([
      credit,
      source.publisher,
      source.publisher,
    ]);
    expect(authors).toEqual([undefined, credit, credit]);
  },
);

test("serves both leagues and only known demo articles", async () => {
  const get = (path: string) => demo(new Request(`https://example.com${path}`));
  expect(
    (await get("/api/news").json()).items.map(
      (item: { league: string }) => item.league,
    ),
  ).toEqual(["NBA", "Bリーグ"]);
  expect((await get("/api/articles/demo-nba").json()).paragraphs).toHaveLength(
    2,
  );
  expect(get("/api/articles/toString").status).toBe(404);
  expect(get("/other").status).toBe(404);
});

test("prefers an allowed RSS thumbnail and falls back to an image enclosure", () => {
  const config = { ...source, imageOrigins: ["https://example.com"] };
  const date = "<pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate>";
  const entries = [
    '<enclosure url="/fallback.jpg" type="image/jpeg"/><media:thumbnail url="/small.jpg"/>',
    '<media:thumbnail url="https://elsewhere.example/small.jpg"/><enclosure url="/fallback.jpg" type="image/jpeg"/>',
    '<media:thumbnail url="http://[bad"/><media:content url="/photo.jpg" medium="image"/>',
    '<enclosure url="/audio.mp3" type="audio/mpeg"/>',
  ]
    .map(
      (images, index) =>
        `<item><title>News</title><link>https://example.com/articles/${index}</link>${date}${images}</item>`,
    )
    .join("");
  const xml = `<rss xmlns:media="http://search.yahoo.com/mrss/"><channel>${entries}</channel></rss>`;
  expect(parseFeed(xml, config).map((item) => item.thumbnailUrl)).toEqual([
    "https://example.com/small.jpg",
    "https://example.com/fallback.jpg",
    "https://example.com/photo.jpg",
    undefined,
  ]);
});

test("uses an allowed embedded RSS photo when no media thumbnail is supplied", () => {
  const images =
    '<img width="1" src="/pixel.png"><img src="https://other.example/photo.jpg"><img src="/photo.jpg?size=large&amp;crop=1">';
  const rss = `<rss><channel><item><title>Game</title><link>https://example.com/articles/1</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate><description><![CDATA[${images}]]></description></item></channel></rss>`;
  const config = { ...source, imageOrigins: ["https://example.com"] };
  expect(parseFeed(rss, config)[0].thumbnailUrl).toBe(
    "https://example.com/photo.jpg?size=large&crop=1",
  );
});

test("accepts only the four domestic King categories", () => {
  const king = sources.find((entry) => entry.id === "basketballking-b-league");
  if (!king) throw new Error("missing King feed");
  for (const tag of [
    "Bリーグ",
    "B.PREMIER",
    "B.ONE",
    "B.NEXT",
    "大学",
    "Gリーグ",
  ]) {
    const xml = `<rss><channel><item><title>Game</title><link>https://basketballking.jp/news/1</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate><category>国内</category><category>${tag}</category></item></channel></rss>`;
    expect(parseFeed(xml, king)).toHaveLength(tag.startsWith("B") ? 1 : 0);
  }
});

test("registers five feeds with only CBS in English", () => {
  expect(sources.map((s) => s.id).sort()).toEqual([
    "basket-count",
    "basket-count-nba",
    "basketballking-b-league",
    "basketballking-nba",
    "cbs-sports-nba",
  ]);
  expect(sources.filter((s) => s.language === "en").map((s) => s.id)).toEqual([
    "cbs-sports-nba",
  ]);
});
