import { afterEach, expect, test, vi } from "vitest";
import { feedUrl, parseSubscription, readFeed } from "./feed";

const feed = "https://feeds.example.org/feed";
const xml =
  "<rss><channel><title>Example</title><language>en-US</language><item><title>&lt;script&gt;title&lt;/script&gt;</title><link>/news#id</link><description>DO NOT FORWARD</description></item></channel></rss>";
const response = (body = xml, type = "application/rss+xml") =>
  new Response(body, { headers: { "content-type": type } });
afterEach(() => vi.unstubAllGlobals());

test("only public HTTPS domain names and minimal feed options", () => {
  expect(feedUrl(" HTTPS://Feeds.Example.org:443/feed#x ")).toBe(feed);
  expect(feedUrl(`${feed}?format=atom`)).toBe(`${feed}?format=atom`);
  for (const url of [
    "http://example.org",
    "file:///etc",
    "data:,demo",
    "https://localhost",
    "https://127.1",
    "https://[::1]",
    "https://[::ffff:127.0.0.1]",
    "https://2852039166",
    "https://0x7f000001",
    "https://169.254.169.254",
    "https://metadata.google.internal",
    "https://a.local",
    "https://example.org:8080",
    "https://user:pass@example.org",
    "https://example.org/?token=abc",
    feed + "a".repeat(1024),
  ])
    expect(() => feedUrl(url)).toThrow();
});
test("only valid feeds, relative links, text-only headlines and details, no duplicate or unsafe links", () => {
  const atom =
    '<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en" xml:base="https://news.example.org/posts/"><title>Daily</title><entry><title>Title</title><link rel="self" href="/feed"/><link href="1"/><updated>2026-01-02T00:00:00Z</updated><content>hidden</content></entry><entry><title>same</title><link href="1#frag"/></entry><entry><title>bad</title><link href="javascript:alert(1)"/></entry></feed>';
  const parsed = parseSubscription(atom, feed);
  expect(parsed.items).toHaveLength(1);
  expect(parsed.items[0]).toMatchObject({
    title: "Title",
    publisher: "Daily",
    language: "en",
    url: "https://news.example.org/posts/1",
    publishedAt: "2026-01-02T00:00:00.000Z",
    summary: "hidden",
  });
  expect(JSON.stringify(parsed)).not.toContain("<content>");
  for (const body of [
    "<html/>",
    "<rss/>",
    `${xml}broken`,
    `<!DOCTYPE rss>${xml}`,
    xml.replace("/news#id", "http://metadata.google.internal/"),
    `<rss>${"<a>".repeat(40)}${xml}${"</a>".repeat(40)}</rss>`,
  ])
    expect(() => parseSubscription(body, feed)).toThrow();
});
test("no redirect following, HTML, oversized, invalid UTF-8, or blocked upstream content", async () => {
  for (const r of [
    Response.redirect("https://example.org/redirect"),
    response(xml, "text/html"),
    response(xml, "application/xml-not-xml"),
    response("a".repeat(1024 * 1024 + 1)),
    new Response(Uint8Array.of(0xff), {
      headers: { "content-type": "text/xml" },
    }),
    new Response(xml, { status: 403 }),
    new Response(xml, {
      headers: { "content-type": "text/xml", "content-length": "2097152" },
    }),
  ]) {
    const fetch = vi.fn(async () => r);
    vi.stubGlobal("fetch", fetch);
    await expect(readFeed(feed)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});
test("direct requests use CORS without a referrer or credentials", async () => {
  const fetch = vi.fn(async () => response());
  vi.stubGlobal("fetch", fetch);
  await readFeed(feed);
  expect(fetch).toHaveBeenCalledWith(
    feed,
    expect.objectContaining({
      credentials: "omit",
      mode: "cors",
      referrerPolicy: "no-referrer",
      redirect: "manual",
    }),
  );
});

test("accepts publisher and CDN media, rejects private origins, pixels, credentials and active content", () => {
  const entries = [
    '<media:content url="/large.webp"/><media:thumbnail url="/thumb.jpg"/>',
    '<media:content medium="image" url="https://news.example.org/story.png"/>',
    '<media:thumbnail width="1" url="/pixel"/><enclosure type="image/jpeg" url="/actual"/>',
    '<description><![CDATA[<p>Text &amp; more</p><script>evil</script><iframe>ad</iframe><img src="pic.jpg" onerror="evil()">]]></description>',
    ...[
      "http://feeds.example.org/x",
      "https://u:p@feeds.example.org/x",
      "https://127.0.0.1/x",
      "https://feeds.example.org:8000/x",
      "https://localhost/p",
      "//printer.local/p",
      "https://router.lan/p",
      "https://169.254.169.254/p",
      "https://metadata.google.internal/p",
      "https://0x7f000001/p",
      "https://[::ffff:127.0.0.1]/p",
      "https://192.168.1.1/p",
      "https://host/p",
      "https://cdn.example.org/a b",
      `https://cdn.example.org/${"a".repeat(2048)}`,
      "data:image/png,abc",
      "javascript:alert(1)",
    ].map((url) => `<media:thumbnail url="${url}"/>`),
  ];
  const rss = `<rss xmlns:media="http://search.yahoo.com/mrss/"><channel>${entries.map((content, i) => `<item><title>News</title><link>https://news.example.org/articles/${i}</link>${content}</item>`).join("")}</channel></rss>`;
  const { items } = parseSubscription(rss, feed);
  expect(items).toHaveLength(entries.length);
  expect(items.slice(0, 4).map((i) => i.thumbnailUrl)).toEqual([
    "https://feeds.example.org/thumb.jpg",
    "https://news.example.org/story.png",
    "https://feeds.example.org/actual",
    "https://news.example.org/articles/pic.jpg",
  ]);
  expect(items[3].summary).toBe("Text & more");
  expect(items.slice(4).every((i) => !i.thumbnailUrl)).toBe(true);
  expect(JSON.stringify(items)).not.toMatch(/evil|iframe|<img/);
});
test("preserves CDN image queries without retaining fragments or tiny trackers", () => {
  const rss = `<rss xmlns:media="http://search.yahoo.com/mrss/"><channel><item><title>News</title><link>/post</link>
    <media:thumbnail height="1px" url="https://tracker.example.org/pixel"/>
    <media:content medium="image" url="https://cdn.example.org/photo?width=140&amp;sig=a%2Bb#foo"/>
    </item></channel></rss>`;
  expect(parseSubscription(rss, feed).items[0].thumbnailUrl).toBe(
    "https://cdn.example.org/photo?width=140&sig=a%2Bb",
  );
});
test("Atom image enclosures do not replace the article link or duplicate its summary", () => {
  const data = parseSubscription(
    `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>New</title><link rel="enclosure" type="image/jpeg" href="https://cdn.example.com/image"/><link href="/article"/><summary>short</summary><content type="html">&lt;p&gt;one&lt;/p&gt;&lt;p&gt;two&lt;/p&gt;</content></entry></feed>`,
    feed,
  );
  expect(data.items[0]).toMatchObject({
    url: "https://feeds.example.org/article",
    thumbnailUrl: "https://cdn.example.com/image",
    summary: "one\ntwo",
  });
});

test("only the original CBS feed inherits its IDs and language, any feed can use public CDN images", () => {
  const url = "https://www.cbssports.com/rss/headlines/nba/";
  const image = "https://sportshub.cbsistatic.com/photo.jpg";
  const story = "https://www.cbssports.com/nba/news/1";
  const xml = `<rss xmlns:media="http://search.yahoo.com/mrss/"><channel><item><title>Game</title><link>${story}#fragment</link><media:thumbnail url="${image}"/></item></channel></rss>`;
  expect(parseSubscription(xml, url).items[0]).toMatchObject({
    id: `cbs-sports-nba:${story}`,
    thumbnailUrl: image,
    language: "en",
  });
  const other = parseSubscription(xml, feed).items[0];
  expect(other.id).toBe(`feed:${story}`);
  expect(other.language).toBeUndefined();
  expect(other.thumbnailUrl).toBe(image);
});
