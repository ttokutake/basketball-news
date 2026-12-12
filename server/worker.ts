import { demo } from "./demo.ts";
import { rssApi } from "./rss-api.ts";

export default {
  async fetch(request: Request, env: { DEMO_MODE?: string }) {
    if (request.method !== "GET")
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    if (env.DEMO_MODE === "true") return demo(request);
    const { pathname, searchParams } = new URL(request.url);
    return rssApi(pathname, searchParams.get("after") ?? undefined);
  },
};
