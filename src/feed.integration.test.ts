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
test("only valid feeds, relative links, text-only headlines, no body, no duplicate or unsafe links", () => {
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
  });
  expect(JSON.stringify(parsed)).not.toContain("hidden");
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
