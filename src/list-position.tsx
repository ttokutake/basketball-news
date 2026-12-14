import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { Headline } from "./news";

const key = "basketball-news:list-position";
export function readPosition() {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

type Position = {
  previous: string | null;
  seeking: boolean;
  missing: boolean;
  finish: (missing: boolean) => void;
};
const PositionContext = createContext<Position | null>(null);

export function ListPosition({
  children,
  previous,
}: {
  children: ReactNode;
  previous: string | null;
}) {
  const [seeking, setSeeking] = useState(false);
  const [missing, setMissing] = useState(false);
  function finish(notFound: boolean) {
    setSeeking(false);
    setMissing(notFound);
  }
  return (
    <PositionContext value={{ previous, seeking, missing, finish }}>
      {previous &&
        (missing ? (
          <p role="status">前回の位置は今の一覧にありません。</p>
        ) : (
          <button type="button" onClick={() => setSeeking(!seeking)}>
            {seeking ? "前回の位置の検索を中止" : "前回の位置へ"}
          </button>
        ))}
      {children}
    </PositionContext>
  );
}

export function useListPosition(
  items: Headline[] | undefined,
  ready: boolean,
  last: boolean,
) {
  const position = useContext(PositionContext);
  const list = useRef<HTMLUListElement>(null);
  const previous = position?.previous;
  const found = items?.some((item) => item.id === previous);
  const seeking = position?.seeking;
  useEffect(() => {
    if (!position || !ready || !previous) return;
    const marker = document.getElementById("previous-position");
    if (found && marker && seeking) {
      marker.scrollIntoView({ block: "end" });
      marker.focus({ preventScroll: true });
      position.finish(false);
    } else if (found && position.missing) {
      position.finish(false);
    } else if (last && !marker && !position.missing) {
      position.finish(true);
    }
  }, [position, ready, previous, found, seeking, last]);

  useEffect(() => {
    const container = list.current;
    if (!container || !ready || !items?.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter(
          (entry) => entry.isIntersecting && entry.intersectionRatio >= 0.5,
        );
        if (!visible.length || !container.isConnected) return;
        const cards = Array.from(
          document.querySelectorAll<HTMLElement>(".headlines li"),
        );
        const current = readPosition();
        const index = cards.findIndex(
          (card) => card.dataset.article === current,
        );
        // A deeper page may still contain the saved position.
        if (
          current &&
          index < 0 &&
          (!document.querySelector("[data-list-complete]") ||
            document.querySelector("[data-list-partial]"))
        )
          return;
        const bottom = Math.max(
          -1,
          ...visible.map((entry) => cards.indexOf(entry.target as HTMLElement)),
        );
        const id = cards[bottom]?.dataset.article;
        if (id && bottom > index) {
          try {
            localStorage.setItem(key, id);
          } catch {
            observer.disconnect();
          }
        }
      },
      { threshold: 0.5 },
    );
    for (const card of container.children) observer.observe(card);
    return () => observer.disconnect();
  }, [items, ready]);
  return { list, previous, loadNext: seeking && ready && !found };
}
