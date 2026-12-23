import { createRelay } from "./feed-relay.ts";
import { rssApi } from "./rss-api.ts";

const relay = createRelay();

export default {
  async fetch(request: Request) {
    if (request.method !== "GET")
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/api/feed") return relay(request);
    return rssApi(
      pathname,
      searchParams.get("after") ?? undefined,
      searchParams.get("sources") ?? undefined,
    );
  },
};
