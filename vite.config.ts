import { Readable } from "node:stream";
import react from "@vitejs/plugin-react";
import type { Connect, Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { fetchPublic } from "./server/local-upstream.ts";
import { relay } from "./server/worker.ts";

// Loopback-only equivalent of the per-client Worker budget.
let starts: number[] = [];
async function localLimit() {
  const now = Date.now();
  starts = starts.filter((start) => now - start < 60000);
  if (starts.length >= 60) return false;
  starts.push(now);
  return true;
}

// Keep Vite from answering preflight requests on behalf of the relay.
const serveApi: Connect.NextHandleFunction = (request, response, next) => {
  if (!request.url?.startsWith("/api/")) return next();
  const host = request.headers.host ?? "";
  if (
    !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host) ||
    !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
      request.socket.remoteAddress ?? "",
    )
  ) {
    response.writeHead(403).end();
    return;
  }
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers: request.headers as Record<string, string>,
  };
  if (request.method === "POST") {
    init.body = Readable.toWeb(request) as ReadableStream<Uint8Array>;
    init.duplex = "half";
  }
  void relay(
    new Request(`http://${host}${request.url}`, init),
    fetchPublic,
    localLimit,
  )
    .then(async (result) => {
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(await result.text());
    })
    .catch(() => response.end());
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
  server: { host: "127.0.0.1", cors: false },
  preview: { host: "127.0.0.1", cors: false },
  plugins: [react(), newsApi],
  test: {
    coverage: {
      include: ["src/cache.ts", "server/rss.ts"],
      reporter: ["text", "html"],
      thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 },
    },
  },
});
