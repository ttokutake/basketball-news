import type { Source } from "./rss";

// Fixed feed sources for local development and the Worker.
export const sources: readonly Source[] = [
  {
    id: "basketballking-b-league",
    league: "Bリーグ",
    publisher: "バスケットボールキング",
    feedUrl: "https://basketballking.jp/feed",
    articleOrigin: "https://basketballking.jp",
    articlePathPrefix: "/news/",
    imageOrigins: ["https://basketballking.jp"],
    categories: ["Bリーグ", "B.PREMIER", "B.ONE", "B.NEXT"],
  },
  {
    id: "basketballking-nba",
    league: "NBA",
    publisher: "バスケットボールキング",
    feedUrl: "https://basketballking.jp/news/world/nba/feed",
    articleOrigin: "https://basketballking.jp",
    articlePathPrefix: "/news/",
    imageOrigins: ["https://basketballking.jp"],
  },
  {
    id: "basket-count",
    league: "Bリーグ",
    publisher: "バスケット・カウント",
    feedUrl: "https://basket-count.com/category/b-league/feed",
    articleOrigin: "https://basket-count.com",
    articlePathPrefix: "/article/detail/",
    imageOrigins: ["https://basket-count.com"],
  },
  {
    id: "basket-count-nba",
    league: "NBA",
    publisher: "バスケット・カウント",
    feedUrl: "https://basket-count.com/category/nba-nba/feed",
    articleOrigin: "https://basket-count.com",
    articlePathPrefix: "/article/detail/",
    imageOrigins: ["https://basket-count.com"],
  },
  {
    id: "cbs-sports-nba",
    language: "en",
    league: "NBA",
    publisher: "CBS Sports",
    feedUrl: "https://www.cbssports.com/rss/headlines/nba/",
    articleOrigin: "https://www.cbssports.com",
    articlePathPrefix: "/nba/news/",
    imageOrigins: ["https://sportshub.cbsistatic.com"],
  },
];
