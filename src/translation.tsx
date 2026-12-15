import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

type Session = {
  translate(text: string): Promise<string>;
};
type TranslatorApi = {
  availability(options: typeof languages): Promise<string>;
  create(
    options: typeof languages & { monitor?: (target: EventTarget) => void },
  ): Promise<Session>;
};

const languages = { sourceLanguage: "en", targetLanguage: "ja" } as const;
type Translate = (text: string) => Promise<string>;
type Status = "hidden" | "download" | "loading" | "failed" | "ready";
const TranslationContext = createContext<{
  translate?: Translate;
  status: Status;
  download?: { percent?: number };
  initialize: () => void;
}>({ status: "hidden", initialize: () => {} });

function cacheTranslations(session: Session): Translate {
  const translations = new Map<string, Promise<string>>();
  return (text) => {
    const current = translations.get(text);
    if (current) return current;
    const result = Promise.resolve()
      .then(() => session.translate(text))
      .then(
        (translated) => (translated.trim() ? translated : text),
        () => {
          translations.delete(text);
          return text;
        },
      );
    translations.set(text, result);
    return result;
  };
}

const api = (globalThis as typeof globalThis & { Translator?: TranslatorApi })
  .Translator;

export function TranslationProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>("hidden");
  const [translate, setTranslate] = useState<Translate>();

  const pending = useRef(false);
  const [download, setDownload] = useState<{ percent?: number }>();
  const [message, setMessage] = useState("");

  const initialize = useCallback(async (automatic = false) => {
    if (!api || pending.current) return;
    pending.current = true;
    setStatus("loading");
    setMessage("");
    let percent: number | undefined;
    let visible = false;
    const timer = automatic
      ? undefined
      : window.setTimeout(() => {
          visible = true;
          setDownload({ percent });
          setMessage("翻訳データを取得中");
        }, 600);
    function monitor(target: EventTarget) {
      target.addEventListener("downloadprogress", (event) => {
        const { loaded } = event as ProgressEvent;
        if (!Number.isFinite(loaded) || loaded < 0 || loaded > 1) return;
        const next = Math.floor(loaded * 100);
        if (next === percent) return;
        percent = next;
        if (visible) setDownload({ percent });
      });
    }
    try {
      // Only delay the indicator. create() needs the original user activation.
      const session = await api.create(
        automatic ? languages : { ...languages, monitor },
      );
      setTranslate(() => cacheTranslations(session));
      setStatus("ready");
      if (visible) setMessage("翻訳データを取得しました");
    } catch {
      setStatus("failed");
      setMessage("");
    } finally {
      window.clearTimeout(timer);
      visible = false;
      pending.current = false;
      setDownload(undefined);
    }
  }, []);

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api
      .availability(languages)
      .then((availability) => {
        if (!active) return;
        if (availability === "available") void initialize(true);
        if (availability === "downloadable" || availability === "downloading")
          setStatus("download");
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [initialize]);

  return (
    <TranslationContext.Provider
      value={{ translate, status, initialize, download }}
    >
      <span className="translation-announcement" role="status">
        {message}
      </span>
      {children}
    </TranslationContext.Provider>
  );
}

export function useTranslationAvailable() {
  return Boolean(useContext(TranslationContext).translate);
}

export function LanguageControl({
  article = false,
  original,
  onChange,
}: {
  article?: boolean;
  original: boolean;
  onChange: (original: boolean) => void;
}) {
  const { status, initialize, download } = useContext(TranslationContext);
  if (status === "hidden") return null;
  const japanese = status === "ready" && !original;
  const loading = status === "loading";
  const failed = status === "failed";
  function choose(english: boolean) {
    if (loading) return;
    onChange(english);
    if (!english && status !== "ready") initialize();
  }
  const action = failed
    ? "日本語への翻訳を再試行"
    : japanese
      ? "英語に切り替え"
      : "日本語に切り替え";
  const icon = (
    <svg
      aria-hidden="true"
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 5h12M9 2v3m4 0C12 10 8 14 3 17M6 8c1 3 3 5 6 7m0 6 4.5-11L21 21m-7-4h5" />
    </svg>
  );
  return (
    <div className="language">
      <div className="language-control">
        {article ? (
          <button
            type="button"
            aria-disabled={loading}
            onClick={() => choose(japanese)}
          >
            {icon}
            {action}
          </button>
        ) : (
          <label>
            {icon}
            <select
              aria-label="英語記事の表示言語"
              aria-disabled={loading}
              value={japanese || loading ? "ja" : "en"}
              onKeyDown={(event) => {
                if (
                  loading &&
                  !event.ctrlKey &&
                  !event.metaKey &&
                  !event.altKey &&
                  (event.key.length === 1 ||
                    [
                      "Enter",
                      "ArrowDown",
                      "ArrowUp",
                      "Home",
                      "End",
                      "PageDown",
                      "PageUp",
                    ].includes(event.key))
                )
                  event.preventDefault();
              }}
              onChange={(event) => choose(event.target.value === "en")}
            >
              <option value="ja">
                {failed
                  ? "日本語（再試行）"
                  : status === "download"
                    ? "日本語（翻訳を有効にする）"
                    : "日本語"}
              </option>
              <option value="en">英語</option>
            </select>
          </label>
        )}
        {download && (
          <span
            className="translation-progress"
            role="progressbar"
            aria-label="翻訳データを取得中"
            aria-valuenow={download.percent}
          >
            <svg
              aria-hidden="true"
              width="18"
              height="18"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
            >
              <circle cx="10" cy="10" r="8" opacity=".18" />
              <circle
                cx="10"
                cy="10"
                r="8"
                pathLength="100"
                strokeDasharray={`${download.percent ?? 28} 100`}
                transform="rotate(-90 10 10)"
              />
            </svg>
            {download.percent === undefined
              ? "データ取得中"
              : `取得中 ${download.percent}%`}
          </span>
        )}
      </div>
      {failed && (
        <span role="status">
          翻訳を開始できませんでした。英語で表示しています。
        </span>
      )}
    </div>
  );
}

export function TranslatedText({
  text,
  enabled,
}: {
  text: string;
  enabled: boolean;
}) {
  const { translate } = useContext(TranslationContext);
  const [result, setResult] = useState<{
    source: string;
    translate: Translate;
    translation: string;
  }>();
  useEffect(() => {
    if (!enabled || !translate || !text.trim()) return;
    let active = true;
    void translate(text).then((translation) => {
      if (active) setResult({ source: text, translate, translation });
    });
    return () => {
      active = false;
    };
  }, [enabled, text, translate]);

  return enabled && result?.source === text && result.translate === translate
    ? result.translation
    : text;
}
