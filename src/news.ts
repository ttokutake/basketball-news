export type League = "NBA" | "Bリーグ";

export type Headline = {
  id: string;
  league?: League;
  summary?: string;
  title: string;
  publisher: string;
  publishedAt: string;
  url: string;
  thumbnailUrl?: string;
  language?: "en";
};

export type News = {
  items: Headline[];
  unavailable: string[];
  nextCursor?: string;
};
export const NEWS_TTL = 15 * 60_000;
