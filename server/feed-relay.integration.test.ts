import { afterEach, expect, test, vi } from "vitest";
import { feedUrl, parseSubscription, readFeed } from "../src/feed";
import { createRelay } from "./feed-relay";
import worker from "./worker";

const feed = "https://feeds.example.org/feed";
const xml =
  "<rss><channel><title>Example</title><language>en-US</language><item><title>&lt;script&gt;title&lt;/script&gt;</title><link>/news#id</link><description>DO NOT FORWARD</description></item></channel></rss>";
const response = (body = xml, type = "application/rss+xml") =>
  new Response(body, { headers: { "content-type": type } });
function request(url = feed) {
  const r = new Request("https://app.example.org/api/feed", {
    headers: {
      "Sec-Fetch-Site": "same-origin",
      "X-Feed-URL": url,
      "Cf-Access-Jwt-Assertion": "fixture",
      Cookie: "dummy=1",
      Authorization: "dummy",
    },
  });
  return Object.assign(r, { cf: {} });
}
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
test("relay requires protected browser context and rejects invalid requests before any upstream", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const wrong = request();
  wrong.headers.set("Sec-Fetch-Site", "cross-site");
  const noAccess = request();
  noAccess.headers.delete("Cf-Access-Jwt-Assertion");
  for (const r of [
    wrong,
    noAccess,
    new Request(request()),
    request("https://127.1/"),
    request("https://app.example.org/feed"),
    new Request("https://app.example.org/api/feed", { method: "POST" }),
  ]) {
    expect((await worker.fetch(r)).status).toBeGreaterThanOrEqual(400);
  }
  for (const selection of [
    "unknown",
    "https://example.org",
    "basket-count,basket-count",
  ]) {
    expect(
      (
        await worker.fetch(
          new Request(`https://app.example.org/api/news?sources=${selection}`),
        )
      ).status,
    ).toBe(400);
  }
  expect(fetch).not.toHaveBeenCalled();
});
test("caches only safe fields and sends no client cookies, Access headers or credentials", async () => {
  const fetch = vi.fn(async () => response());
  vi.stubGlobal("fetch", fetch);
  const relay = createRelay();
  for (let i = 0; i < 2; i++) {
    const r = await relay(request());
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const data = await r.json();
    expect(data.items[0]).toMatchObject({
      title: "<script>title</script>",
      external: true,
      language: "en",
    });
    expect(JSON.stringify(data)).not.toContain("DO NOT FORWARD");
  }
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    feed,
    expect.objectContaining({
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      headers: { Accept: expect.stringContaining("application/atom+xml") },
      signal: expect.any(AbortSignal),
    }),
  );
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
    const res = await createRelay()(request());
    expect(res.status).toBe(502);
    expect(await res.text()).toBe("");
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});
test("limits relay work, including failed lookups", async () => {
  const fetch = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", fetch);
  const relay = createRelay();
  for (let i = 0; i < 30; i++)
    expect((await relay(request())).status).toBe(502);
  expect((await relay(request())).status).toBe(429);
  expect(fetch).toHaveBeenCalledTimes(30);
});
test("direct requests use CORS without a referrer or credentials", async () => {
  const fetch = vi.fn(async () => response());
  vi.stubGlobal("fetch", fetch);
  await readFeed(feed, true);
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
test("does not reuse upstream private responses across requests", async () => {
  const fetch = vi.fn(async () => {
    const r = response();
    r.headers.set("Cache-Control", "private, no-store");
    return r;
  });
  vi.stubGlobal("fetch", fetch);
  const relay = createRelay();
  for (let i = 0; i < 2; i++) expect((await relay(request())).status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(2);
});
