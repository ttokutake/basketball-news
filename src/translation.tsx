import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";

type Session = {
  translate(text: string): Promise<string>;
};
type TranslatorApi = {
  availability(options: typeof languages): Promise<string>;
  create(options: typeof languages): Promise<Session>;
};

const languages = { sourceLanguage: "en", targetLanguage: "ja" } as const;
type Translate = (text: string) => Promise<string>;
type Status = "hidden" | "download" | "loading" | "failed" | "ready";
const TranslationContext = createContext<{
  translate?: Translate;
  status: Status;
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

  const initialize = useCallback(async () => {
    if (!api) return;
    setStatus("loading");
    try {
      const session = await api.create(languages);
      setTranslate(() => cacheTranslations(session));
      setStatus("ready");
    } catch {
      setStatus("failed");
    }
  }, []);

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api
      .availability(languages)
      .then((availability) => {
        if (!active) return;
        if (availability === "available") void initialize();
        if (availability === "downloadable" || availability === "downloading")
          setStatus("download");
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [initialize]);

  return (
    <TranslationContext.Provider value={{ translate, status, initialize }}>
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
  const { status, initialize } = useContext(TranslationContext);
  if (status === "hidden") return null;
  const japanese = status === "ready" && !original;
  const loading = status === "loading";
  const failed = status === "failed";
  function choose(english: boolean) {
    onChange(english);
    if (!english && status !== "ready") initialize();
  }
  const action = loading
    ? "翻訳を準備中…"
    : failed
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
      {article ? (
        <button
          type="button"
          disabled={loading}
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
            disabled={loading}
            value={japanese ? "ja" : "en"}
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
      {loading && !article && <span role="status">翻訳を準備中…</span>}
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
