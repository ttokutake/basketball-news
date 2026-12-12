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
const TranslationContext = createContext<Translate | undefined>(undefined);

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
  const [status, setStatus] = useState<
    "hidden" | "download" | "loading" | "failed"
  >("hidden");
  const [translate, setTranslate] = useState<Translate>();

  const initialize = useCallback(async () => {
    if (!api) return;
    setStatus("loading");
    try {
      const session = await api.create(languages);
      setTranslate(() => cacheTranslations(session));
      setStatus("hidden");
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
    <TranslationContext.Provider value={translate}>
      {(status === "download" || status === "failed") && (
        <button type="button" onClick={initialize}>
          日本語翻訳を有効にする
        </button>
      )}
      {status === "loading" && <p role="status">翻訳を準備中…</p>}
      {status === "failed" && (
        <p role="status">翻訳を開始できませんでした。原文を表示しています。</p>
      )}
      {children}
    </TranslationContext.Provider>
  );
}

export function useTranslationAvailable() {
  return Boolean(useContext(TranslationContext));
}

export function TranslatedText({
  text,
  enabled,
}: {
  text: string;
  enabled: boolean;
}) {
  const translate = useContext(TranslationContext);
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
