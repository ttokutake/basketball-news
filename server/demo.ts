import type { Headline } from "../src/news";
import { pageNews } from "./news-page.ts";

const demoImageUrl = "/images/demo-basketball.png";
const fixtures: Headline[] = [
  {
    id: "demo-nba",
    league: "NBA",
    thumbnailUrl: demoImageUrl,
    title: "若手ガードが終盤に連続得点",
    publisher: "NBAサンプル",
    publishedAt: "2026-12-09T02:00:00Z",
    url: "https://example.com/nba",
  },
  {
    id: "demo-b",
    league: "Bリーグ",
    thumbnailUrl: demoImageUrl,
    title: "ホームチームが延長戦を制す",
    publisher: "Bリーグサンプル",
    publishedAt: "2026-12-09T01:00:00Z",
    url: "https://example.com/b-league",
  },
];
const articles: Record<string, string[]> = {
  "demo-nba": [
    "第4クォーター終盤、若手ガードが連続で得点した。",
    "チームは残り時間を守り切った。",
  ],
  "demo-b": [
    "ホームチームは延長戦の最後に逆転した。",
    "試合後、選手は守備の連携が勝因だったと振り返った。",
  ],
};

export function demo(request: Request) {
  const { pathname, searchParams } = new URL(request.url);
  if (pathname === "/api/news")
    return Response.json(
      pageNews(fixtures, [], searchParams.get("after") ?? undefined),
    );
  const id = pathname.slice("/api/articles/".length);
  if (pathname.startsWith("/api/articles/") && Object.hasOwn(articles, id)) {
    return Response.json({
      paragraphs: articles[id],
      image: {
        url: demoImageUrl,
        alt: "屋内コートでゴールに向かうバスケットボールのイメージ",
      },
    });
  }
  return new Response(null, { status: 404 });
}
