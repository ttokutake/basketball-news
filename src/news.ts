export type League = "NBA" | "Bリーグ";

export type Headline = {
  id: string;
  league?: League;
  summary?: string;
  external?: boolean; // Older cached headlines had no feed text.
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
  unavailableIds?: string[];
  nextCursor?: string;
};
export type Article = {
  paragraphs: string[];
  fromRss?: boolean;
  author?: string;
  image?: { url: string; alt: string };
};
export const NEWS_TTL = 15 * 60_000;
export const ARTICLE_TTL = 60 * 60_000;
