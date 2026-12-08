import { demo } from "./demo.ts";
import { pageNews } from "./news-page.ts";
import {
  imageUrl as allowedImageUrl,
  allowsArticle,
  parseFeed,
  type Source,
} from "./rss.ts";
import { sources } from "./sources.ts";

declare const HTMLRewriter: new () => {
  on(
    selector: string,
    handlers: {
      element?: (element: {
        remove(): void;
        getAttribute(name: string): string | null;
      }) => void;
      text?: (chunk: { text: string }) => void;
    },
  ): InstanceType<typeof HTMLRewriter>;
  transform(response: Response): Response;
};

async function upstream(url: string, accept: RegExp) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (
    !response.ok ||
    !accept.test(response.headers.get("content-type") ?? "")
  ) {
    throw new Error("Invalid upstream response");
  }
  return response;
}

async function boundedText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing upstream body");
  const decoder = new TextDecoder();
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > 2 * 1024 * 1024) throw new Error("Upstream body too large");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

export async function fetchFeed(source: Source) {
  const response = await upstream(
    source.feedUrl,
    source.rssWithHtmlContentType ? /(?:xml|rss|text\/html)/i : /(?:xml|rss)/i,
  );
  const xml = await boundedText(response);
  if (
    !/^\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<rss[\s>]/i.test(xml)
  )
    throw new Error("Expected an RSS document");
  return xml;
}

export async function news(configured: readonly Source[], after?: string) {
  const results = await Promise.allSettled(
    configured.map(async (source) => {
      return parseFeed(await fetchFeed(source), source);
    }),
  );
  const unavailable = configured
    .filter((_, index) => results[index].status === "rejected")
    .map((source) => source.publisher);
  if (unavailable.length === configured.length)
    return Response.json({ unavailable }, { status: 502 });
  const items = results.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [],
  );
  return Response.json(pageNews(items, unavailable, after));
}

async function article(id: string, configured: readonly Source[]) {
  try {
    const decoded = decodeURIComponent(id);
    const separator = decoded.indexOf(":");
    const source = configured.find(
      (candidate) => candidate.id === decoded.slice(0, separator),
    );
    if (!source) return new Response(null, { status: 404 });
    const url = new URL(decoded.slice(separator + 1));
    if (!allowsArticle(source, url)) return new Response(null, { status: 404 });

    const response = await upstream(url.href, /text\/html/i);
    const paragraphs: string[] = [];
    let imageUrl: string | undefined;
    let imageAlt = "";
    const rewriter = new HTMLRewriter()
      .on('meta[property="og:image"], meta[property="og:image:secure_url"]', {
        element(element) {
          const content = element.getAttribute("content")?.trim();
          if (!content || imageUrl) return;
          imageUrl = allowedImageUrl(source, content, url);
        },
      })
      .on('meta[property="og:image:alt"]', {
        element(element) {
          imageAlt ||= element.getAttribute("content")?.trim() ?? "";
        },
      })
      .on("script, style, aside, nav", {
        element: (element) => element.remove(),
      })
      .on(source.paragraphSelector, {
        element() {
          paragraphs.push("");
        },
        text(chunk) {
          paragraphs[paragraphs.length - 1] += chunk.text;
        },
      });
    const html = await boundedText(response);
    await rewriter
      .transform(
        new Response(html, {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      )
      .arrayBuffer();
    const cleaned = paragraphs
      .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (!cleaned.length) throw new Error("No article text");
    return Response.json({
      paragraphs: cleaned,
      image: imageUrl && { url: imageUrl, alt: imageAlt },
    });
  } catch {
    return new Response(null, { status: 502 });
  }
}

export default {
  async fetch(request: Request, env: { DEMO_MODE?: string }) {
    if (request.method !== "GET")
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    if (env.DEMO_MODE === "true") return demo(request);
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/api/news")
      return news(sources, searchParams.get("after") ?? undefined);
    if (pathname.startsWith("/api/articles/"))
      return article(pathname.slice("/api/articles/".length), sources);
    return new Response(null, { status: 404 });
  },
};
