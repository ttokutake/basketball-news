import react from "@vitejs/plugin-react";
import type { Connect, Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { demo } from "./server/demo.ts";
import { localRss } from "./server/local-rss.ts";

const serveApi =
  (useLiveFeeds: boolean): Connect.NextHandleFunction =>
  (request, response, next) => {
    if (!request.url?.startsWith("/api/") || request.method !== "GET")
      return next();
    const url = new URL(request.url, "http://localhost");
    if (
      useLiveFeeds &&
      (!["127.0.0.1", "localhost", "[::1]"].includes(
        request.headers.host?.split(/:(?=\d+$)/)[0] ?? "",
      ) ||
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
          request.socket.remoteAddress ?? "",
        ))
    ) {
      response.statusCode = 403;
      response.end();
      return;
    }
    const reply = useLiveFeeds
      ? localRss(url.pathname, url.searchParams.get("after") ?? undefined)
      : Promise.resolve(demo(new Request(url)));
    void reply
      .then(async (result) => {
        response.statusCode = result.status;
        const contentType = result.headers.get("content-type");
        if (contentType) response.setHeader("Content-Type", contentType);
        response.end(await result.text());
      })
      .catch(next);
  };

const demoApi: Plugin = {
  name: "basketball-news-demo",
  configureServer(server) {
    server.middlewares.use(serveApi(process.env.BASKETBALL_DEMO !== "1"));
  },
  configurePreviewServer(server) {
    server.middlewares.use(serveApi(process.env.BASKETBALL_LIVE_RSS === "1"));
  },
};

export default defineConfig({
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
  plugins: [react(), demoApi],
  test: {
    coverage: {
      // Cloudflare's HTMLRewriter path requires a preview with enabled sources.
      include: ["src/cache.ts", "server/rss.ts", "server/demo.ts"],
      reporter: ["text", "html"],
      thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 },
    },
  },
});
