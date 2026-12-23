import { rssApi } from "./rss-api.ts";
import { sources } from "./sources.ts";

// Only the fixed feeds in sources.ts are fetched here. Bound upstream work
// per isolate, including failed requests. This is not a global quota.
let active = 0;
let starts: number[] = [];

export default {
  async fetch(request: Request) {
    if (request.method !== "GET")
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    const site = request.headers.get("sec-fetch-site");
    if (
      (site && site !== "same-origin" && site !== "none") ||
      request.headers.has("X-Feed-URL")
    )
      return new Response(null, { status: 403 });
    if (request.url.length > 8192) return new Response(null, { status: 414 });
    const { pathname, searchParams } = new URL(request.url);
    const list = pathname === "/api/news";
    if (!list && !pathname.startsWith("/api/articles/"))
      return new Response(null, { status: 404 });
    const after = searchParams.get("after") ?? undefined;
    const selection = searchParams.get("sources") ?? undefined;
    if (
      searchParams.size &&
      (!list || searchParams.size !== 1 || !(after || selection))
    )
      return new Response(null, { status: 400 });
    const cost = list ? (selection?.split(",").length ?? sources.length) : 1;
    if (cost > sources.length) return new Response(null, { status: 400 });
    const now = Date.now();
    starts = starts.filter((start) => now - start < 60_000);
    if (active + cost > 6 || starts.length + cost > 30)
      return new Response(null, {
        status: 429,
        headers: { "Retry-After": "60", "Cache-Control": "no-store" },
      });
    active += cost;
    for (let i = 0; i < cost; i++) starts.push(now);
    try {
      return await rssApi(pathname, after, selection);
    } finally {
      active -= cost;
    }
  },
};
