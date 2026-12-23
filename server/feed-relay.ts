import { type FeedResult, feedUrl, readFeed } from "../src/feed.ts";

// Per-isolate limits complement the existing Access application. They cannot
// replace Access or enforce a global quota across Cloudflare data centers.
export function createRelay() {
  const cache = new Map<string, { expires: number; data: FeedResult }>();
  let windowStart = Date.now(),
    requests = 0,
    active = 0;
  return async function relay(request: Request) {
    const local = new URL(request.url);
    const deny = (status: number) => new Response(null, { status });
    if (
      request.method !== "GET" ||
      local.search ||
      request.body ||
      !("cf" in request) ||
      !request.headers.has("Cf-Access-Jwt-Assertion") ||
      request.headers.get("Sec-Fetch-Site") !== "same-origin"
    )
      return deny(403);
    let url: string;
    try {
      url = feedUrl(request.headers.get("X-Feed-URL") ?? "");
      if (new URL(url).hostname === local.hostname) return deny(400);
    } catch {
      return deny(400);
    }
    const reply = (data: FeedResult) =>
      Response.json(data, {
        headers: {
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    const now = Date.now();
    const saved = cache.get(url);
    if (saved && saved.expires > now) return reply(saved.data);
    if (now - windowStart >= 60000) {
      windowStart = now;
      requests = 0;
    }
    if (active >= 4 || requests >= 30) return deny(429);
    requests++;
    active++;
    try {
      const data = await readFeed(url, false, (data) => {
        if (cache.size >= 32) cache.delete(cache.keys().next().value as string);
        cache.set(url, { data, expires: now + 600000 });
      });
      return reply(data);
    } catch {
      return deny(502);
    } finally {
      active--;
    }
  };
}
