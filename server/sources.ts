import type { Source } from "./rss";

// Legacy article IDs, categories and display names only. Not a relay allowlist.
export const sources: readonly Source[] = [
  {
    id: "basketballking-b-league",
    league: "Bリーグ",
    publisher: "バスケットボールキング",
    feedUrl: "https://basketballking.jp/feed",
    articleOrigin: "https://basketballking.jp",
    articlePathPrefix: "/news/",
    categories: ["Bリーグ", "B.PREMIER", "B.ONE", "B.NEXT"],
  },
  {
    id: "basketballking-nba",
    league: "NBA",
    publisher: "バスケットボールキング",
    feedUrl: "https://basketballking.jp/news/world/nba/feed",
    articleOrigin: "https://basketballking.jp",
    articlePathPrefix: "/news/",
  },
  {
    id: "basket-count",
    league: "Bリーグ",
    publisher: "バスケット・カウント",
    feedUrl: "https://basket-count.com/category/b-league/feed",
    articleOrigin: "https://basket-count.com",
    articlePathPrefix: "/article/detail/",
  },
  {
    id: "basket-count-nba",
    league: "NBA",
    publisher: "バスケット・カウント",
    feedUrl: "https://basket-count.com/category/nba-nba/feed",
    articleOrigin: "https://basket-count.com",
    articlePathPrefix: "/article/detail/",
  },
];
