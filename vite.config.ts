import react from "@vitejs/plugin-react";
import type { Connect, Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { rssApi } from "./server/rss-api.ts";

const serveApi: Connect.NextHandleFunction = (request, response, next) => {
  if (!request.url?.startsWith("/api/") || request.method !== "GET")
    return next();
  const url = new URL(request.url, "http://localhost");
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(
      request.headers.host?.split(/:(?=\d+$)/)[0] ?? "",
    ) ||
    !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
      request.socket.remoteAddress ?? "",
    )
  ) {
    response.statusCode = 403;
    response.end();
    return;
  }
  void rssApi(
    url.pathname,
    url.searchParams.get("after") ?? undefined,
    url.searchParams.get("sources") ?? undefined,
  )
    .then(async (result) => {
      response.statusCode = result.status;
      const contentType = result.headers.get("content-type");
      if (contentType) response.setHeader("Content-Type", contentType);
      response.end(await result.text());
    })
    .catch(next);
};

const newsApi: Plugin = {
  name: "rss-feed-reader-api",
  configureServer(server) {
    server.middlewares.use(serveApi);
  },
  configurePreviewServer(server) {
    server.middlewares.use(serveApi);
  },
};

export default defineConfig({
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
  plugins: [react(), newsApi],
  test: {
    coverage: {
      include: ["src/cache.ts", "server/rss.ts"],
      reporter: ["text", "html"],
      thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 },
    },
  },
});
