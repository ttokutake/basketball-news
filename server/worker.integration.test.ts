import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { cbsFeed, readFeed } from "../src/feed";
import { sources } from "./sources";
import handler from "./worker";

const allow = { limit: async () => ({ success: true }) };
const env = { FEED_RATE_LIMIT: allow, RELAY_RATE_LIMIT: allow };
const serve = (req: Request) => handler.fetch(req, env);

const origin = "https://reader.example.org";
const feed = "https://feeds.example.org/news.xml";
const path = `${origin}/api/feed`;
const xml = `<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>News</title><item><title>Story</title><link>https://feeds.example.org/1</link><description>Teaser···</description><content:encoded><![CDATA[<script>hidden</script><img src="https://metadata.google.internal/p"/><img src="https://cdn.example.net/photo.jpg"/><p>${"x".repeat(8001)}</p>]]></content:encoded></item></channel></rss>`;
const atom =
  '<feed xmlns="http://www.w3.org/2005/Atom"><title>Posts</title><entry><title>New</title><link href="/post"/><summary>Summary</summary></entry></feed>';
function request(
  value: unknown = { feed },
  headers: Record<string, string> = {},
  url = path,
) {
  return new Request(url, {
    method: "POST",
    headers: {
      Origin: origin,
      "CF-Connecting-IP": "192.0.2.1",
      "Sec-Fetch-Site": "same-origin",
      "X-RSS-Relay": "1",
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(value),
  });
}
const response = (data = xml, type = "application/rss+xml") =>
  new Response(data, { headers: { "content-type": type } });
function secure(r: Response) {
  expect(r.headers.has("access-control-allow-origin")).toBe(false);
  expect(r.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(r.headers.get("content-security-policy")).toContain("sandbox");
  expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  expect(r.headers.get("cache-control")).toContain("no-store");
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("only accepts same-origin JSON POST from the reader, including on errors", async () => {
  const get = vi.fn();
  vi.stubGlobal("fetch", get);
  for (const req of [
    new Request(path),
    new Request(path, { method: "OPTIONS" }),
    new Request(`${origin}/api/articles/id`),
    new Request(`${origin}/api/news`),
    request({ feed }, { Origin: "null" }),
    request({ feed }, { Origin: "https://other.example.org" }),
    request({ feed }, { "Sec-Fetch-Site": "same-site" }),
    request({ feed }, { "Sec-Fetch-Site": "cross-site" }),
    request({ feed }, { "X-RSS-Relay": "" }),
    request({ feed }, { "Content-Type": "text/plain" }),
    request({ feed }, { "Content-Encoding": "gzip" }),
    request({ feed }, { "Content-Length": "2049" }),
    request({ feed }, {}, `${path}?url=ignored`),
    request({ feed, url: feed }),
    request(null),
    request({ feed: "a".repeat(2049) }),
  ]) {
    const r = await serve(req);
    secure(r);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await r.text()).toBe("");
  }
  expect(get).not.toHaveBeenCalled();
});

test("rejects non-public destinations, aliases, secret query strings and noncanonical input before GET", async () => {
  const get = vi.fn();
  vi.stubGlobal("fetch", get);
  for (const url of [
    `${origin}/feed`,
    cbsFeed,
    "file:///feed",
    "http://example.org/",
    "https://local/",
    "https://metadata.google.internal/",
    "https://127.1/",
    "https://0177.0.0.1/",
    "https://2130706433/",
    "https://0x7f000001/",
    "https://[::ffff:127.0.0.1]/",
    "https://169.254.169.254/",
    "https://10.0.0.1/",
    "https://[::1]/",
    "https://a.localhost/",
    "https://printer.lan/",
    "https://public.example.org:8080/",
    "https://user:pass@example.org/",
    `${feed}?token=secret`,
    `${feed}#fragment`,
    feed + "a".repeat(1024),
  ]) {
    expect((await serve(request({ feed: url }))).status, url).toBe(400);
  }
  expect(get).not.toHaveBeenCalled();
});

test("fetches the feed once, forwards no credentials, returns normalized feed text and never follows links", async () => {
  const get = vi
    .fn()
    .mockResolvedValueOnce(response())
    .mockResolvedValueOnce(response(atom, "application/atom+xml"));
  vi.stubGlobal("fetch", get);
  const log = vi.spyOn(console, "warn");
  const r = await serve(
    request({ feed }, { Cookie: "private", Authorization: "Bearer private" }),
  );
  secure(r);
  expect(r.status).toBe(200);
  const body = await r.json();
  expect(body.items[0]).toMatchObject({
    title: "Story",
    summary: `${"x".repeat(8000)}…`,
    thumbnailUrl: "https://cdn.example.net/photo.jpg",
  });
  expect(JSON.stringify(body)).not.toMatch(
    /Teaser|hidden|<img|<script|rssContent/,
  );
  expect(get).toHaveBeenCalledExactlyOnceWith(feed, {
    method: "GET",
    headers: { Accept: expect.stringContaining("application/rss+xml") },
    credentials: "omit",
    redirect: "manual",
    cache: "no-store",
    signal: expect.any(AbortSignal),
  });
  const result = await serve(
    request({ feed: "https://other.example.org/feed.atom" }),
  );
  expect((await result.json()).items[0]).toMatchObject({
    id: "feed:https://other.example.org/post",
    summary: "Summary",
  });
  expect(log).not.toHaveBeenCalled();
});

test("direct and relayed RSS and Atom use the same safe body or fallback", async () => {
  const fullAtom = atom.replace(
    "</entry>",
    '<content type="html"><![CDATA[<p>First</p><iframe>hidden</iframe><p>Last</p>]]></content></entry>',
  );
  for (const [data, mime, expected] of [
    [xml, "application/rss+xml", `${"x".repeat(8000)}…`],
    [atom, "application/atom+xml", "Summary"],
    [
      fullAtom.replace(
        "<p>First</p><iframe>hidden</iframe><p>Last</p>",
        "<script>hidden</script>",
      ),
      "application/atom+xml",
      "Summary",
    ],
    [fullAtom, "application/atom+xml", "First\nLast"],
    [
      atom.replace("<summary>Summary</summary>", ""),
      "application/atom+xml",
      "",
    ],
  ]) {
    vi.stubGlobal("fetch", async () => response(data, mime));
    const direct = await readFeed(feed);
    expect(direct.items[0].summary).toBe(expected);
    expect(await (await serve(request())).json()).toEqual(direct);
  }
});

test("rejects HTTP refusals, redirects, HTML, DTD, partial and oversized or malformed feeds without returning upstream data", async () => {
  const get = vi.fn();
  vi.stubGlobal("fetch", get);
  const log = vi.spyOn(console, "warn");
  for (const bad of [
    ...[401, 403, 406, 429, 500].map((status) => new Response(xml, { status })),
    new Response(xml, {
      status: 302,
      headers: { location: "https://other.example.org/" },
    }),
    response(xml, "text/html"),
    response(xml, "application/octet-stream"),
    response("<html>not a feed</html>"),
    response("<rss><channel/></rss>"),
    response(`<!DOCTYPE rss>${xml}`),
    response(xml.slice(0, -6)),
    new Response(xml, {
      headers: { "content-type": "text/xml", "content-range": "bytes 0-9/20" },
    }),
    new Response(xml, {
      headers: { "content-type": "text/xml", "content-length": "1048577" },
    }),
    response(xml + " ".repeat(1048576)),
    new Response(Uint8Array.of(255), {
      headers: { "content-type": "text/xml" },
    }),
    new Error("private connection details"),
  ]) {
    get.mockReset();
    if (bad instanceof Error) get.mockRejectedValueOnce(bad);
    else get.mockResolvedValueOnce(bad);
    const r = await serve(request());
    expect(r.status).toBe(502);
    secure(r);
    expect(await r.text()).toBe("");
    expect(get).toHaveBeenCalledTimes(1);
  }
  expect(log).not.toHaveBeenCalled();
});

test("preserves the domestic categories, article IDs, image and summary in the relay", async () => {
  const get = vi.fn();
  vi.stubGlobal("fetch", get);
  for (const s of sources) {
    const url = `${s.articleOrigin + s.articlePathPrefix}1`;
    const item = `<item><category>Bリーグ</category><title>News</title><link>${url}</link><pubDate>Thu, 10 Dec 2026 03:00:00 GMT</pubDate><description><![CDATA[<img src="/thumb.jpg">Excerpt]]></description></item>`;
    for (const [content, expected] of [
      ["", "Excerpt"],
      ["<script>hidden</script>", "Excerpt"],
      ["<p>Full story</p><script>hidden</script>", "Full story"],
    ]) {
      const entry = content
        ? item.replace(
            "</item>",
            `<content:encoded><![CDATA[${content}]]></content:encoded></item>`,
          )
        : item;
      const rss = `<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>${entry}</channel></rss>`;
      get.mockImplementation(async () => response(rss));
      const data = await (await serve(request({ feed: s.feedUrl }))).json();
      expect(data).toEqual(await readFeed(s.feedUrl));
      expect(data.items[0]).toMatchObject({
        id: `${s.id}:${url}`,
        summary: expected,
        thumbnailUrl: `${s.articleOrigin}/thumb.jpg`,
      });
    }
  }
});

test("limits concurrent requests to six and releases slots after failures", async () => {
  vi.resetModules();
  const { default: isolated } = await import("./worker");
  vi.useFakeTimers();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const get = vi.fn(async () => {
    await gate;
    return new Response(null, { status: 503 });
  });
  vi.stubGlobal("fetch", get);
  const six = Array.from({ length: 6 }, () => isolated.fetch(request(), env));
  expect((await isolated.fetch(request(), env)).status).toBe(429);
  release();
  await Promise.all(six);
  expect(get).toHaveBeenCalledTimes(6);
  expect((await isolated.fetch(request(), env)).status).toBe(502);
});

test("never contacts the feed if the client IP or either counter is unavailable", async () => {
  const get = vi.fn();
  vi.stubGlobal("fetch", get);
  const noIp = request();
  noIp.headers.delete("CF-Connecting-IP");
  expect((await serve(noIp)).status).toBe(429);
  for (const key of Object.keys(env)) {
    for (const invalid of [
      undefined,
      {
        limit: async () => {
          throw new Error("unavailable");
        },
      },
      { limit: async () => ({ success: "yes" }) },
    ]) {
      const r = await handler.fetch(request(), { ...env, [key]: invalid });
      secure(r);
      expect([429, 502]).toContain(r.status);
      expect(await r.text()).toBe("");
    }
  }
  expect(get).not.toHaveBeenCalled();
});

test("three batches of 20 per IP fit, then the IP and location budgets block further GETs", async () => {
  const config = JSON.parse(
    readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
  );
  const limits = [...config.ratelimits, ...config.previews.ratelimits];
  expect(new Set(limits.map((l) => l.namespace_id)).size).toBe(4);
  expect(config.compatibility_flags).toContain("global_fetch_strictly_public");
  function counter(name: string) {
    const { period, limit } = config.ratelimits.find(
      (l: { name: string }) => l.name === name,
    ).simple;
    expect(period).toBe(60);
    const counts = new Map<string, number>();
    return {
      limit: async ({ key }: { key: string }) => {
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return { success: n <= limit };
      },
    };
  }
  const bindings = {
    FEED_RATE_LIMIT: counter("FEED_RATE_LIMIT"),
    RELAY_RATE_LIMIT: counter("RELAY_RATE_LIMIT"),
  };
  const get = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", get);
  const attempt = (ip: string) =>
    handler.fetch(request({ feed }, { "CF-Connecting-IP": ip }), bindings);
  for (const ip of ["192.0.2.1", "192.0.2.2"]) {
    for (let i = 0; i < 60; i++) expect((await attempt(ip)).status).toBe(502);
    const limited = await attempt(ip);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    secure(limited);
  }
  expect((await attempt("192.0.2.3")).status).toBe(429);
  expect(get).toHaveBeenCalledTimes(120);
});

test("a stalled POST body is cancelled before any GET", async () => {
  const abort = new AbortController();
  const get = vi.fn();
  vi.stubGlobal("fetch", get);
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: request().headers,
    body: new ReadableStream(),
    duplex: "half",
    signal: abort.signal,
  };
  const pending = serve(new Request(path, init));
  abort.abort();
  expect((await pending).status).toBe(400);
  expect(get).not.toHaveBeenCalled();
});

test("aborts an upstream timeout without retrying", async () => {
  vi.resetModules();
  const { default: isolated } = await import("./worker");
  const abort = new AbortController();
  const timer = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) =>
      ms === 8000 ? abort.signal : new AbortController().signal,
    );
  const get = vi.fn(async (_url, init) => {
    abort.abort();
    init.signal.throwIfAborted();
  });
  vi.stubGlobal("fetch", get);
  const r = await isolated.fetch(request(), env);
  expect(timer).toHaveBeenCalledWith(8000);
  expect(r.status).toBe(502);
  expect(get).toHaveBeenCalledTimes(1);
});

test("accepts Atom labelled as RDF XML but does not relay a general RDF document", async () => {
  const mime = "application/rdf+xml; charset=UTF-8";
  const get = vi
    .fn()
    .mockResolvedValueOnce(response(atom, mime))
    .mockResolvedValueOnce(
      response(
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>',
        mime,
      ),
    );
  vi.stubGlobal("fetch", get);
  const r = await serve(
    request({ feed: "https://league.example.org/news.rdf" }),
  );
  expect(r.status).toBe(200);
  expect((await r.json()).items[0].title).toBe("New");
  expect((await serve(request())).status).toBe(502);
});
