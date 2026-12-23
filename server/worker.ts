import { rssApi } from "./rss-api.ts";

export default {
  async fetch(request: Request) {
    if (request.method !== "GET")
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    const { pathname, searchParams } = new URL(request.url);
    return rssApi(pathname, searchParams.get("after") ?? undefined);
  },
};
