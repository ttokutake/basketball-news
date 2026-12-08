import { localSources } from "./local-sources.ts";
import { parseFeed } from "./rss.ts";
import { fetchFeed, news } from "./worker.ts";

const articlePath = "/api/articles/";

export async function localRss(path: string, after?: string) {
  if (path === "/api/news") return news(localSources, after);
  if (!path.startsWith(articlePath)) return new Response(null, { status: 404 });

  let id: string;
  try {
    id = decodeURIComponent(path.slice(articlePath.length));
  } catch {
    return new Response(null, { status: 400 });
  }

  const source = localSources.find((source) => id.startsWith(`${source.id}:`));
  if (!source) return new Response(null, { status: 403 });
  try {
    let article:
      | {
          rssContent: string;
          author?: string;
          image?: { url: string; alt: string };
        }
      | undefined;
    parseFeed(
      await fetchFeed(source),
      source,
      (item, rssContent, author, mainImageUrl) => {
        if (item.id !== id) return;
        article = {
          rssContent,
          author,
          image: mainImageUrl ? { url: mainImageUrl, alt: "" } : undefined,
        };
      },
    );
    return article
      ? Response.json(article, {
          headers: { "Cache-Control": "private, no-store" },
        })
      : new Response(null, { status: 403 });
  } catch {
    return new Response(null, { status: 502 });
  }
}
