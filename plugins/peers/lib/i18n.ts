// Peers' text in the language from Settings → Plugins → Peers → Language, or
// the system's (English when it is not one we have).
import { useSettings } from "@get-bb/plugin-sdk/app";
import { resolveLanguage, type Language } from "./language";
import { de } from "./messages/de";
import { es } from "./messages/es";
import { fr } from "./messages/fr";
import { ja } from "./messages/ja";
import type { Catalog, MessageKey } from "./messages/keys";
import { ko } from "./messages/ko";
import { zhCn } from "./messages/zh-cn";
import { zhTw } from "./messages/zh-tw";

const CATALOGS: Record<Exclude<Language, "en">, Catalog> = { ja, "zh-CN": zhCn, "zh-TW": zhTw, ko, es, fr, de };

/** The last setting seen, so Peers starts in it before settings load. */
const CACHE_KEY = "peers:language";

function cachedSetting(): string {
  try {
    return window.localStorage.getItem(CACHE_KEY) ?? "auto";
  } catch {
    return "auto";
  }
}

let current: Language = resolveLanguage(cachedSetting());
let remembered: string | null = null;

/** The language the text is in now, as a BCP 47 tag for Intl. */
export function language(): Language {
  return current;
}

/**
 * Follow the Language setting. Call it at the top of each surface, before
 * anything calls t(), so a change re-renders the surface in the new language.
 */
export function useLanguage(): Language {
  const { values } = useSettings();
  if (values !== undefined) {
    const setting = typeof values.language === "string" ? values.language : "auto";
    current = resolveLanguage(setting);
    if (remembered !== setting) {
      remembered = setting;
      try {
        window.localStorage.setItem(CACHE_KEY, setting);
      } catch {
        // only a head start for the next load
      }
    }
  }
  return current;
}

/** The text in the current language, with "{name}" placeholders filled in. */
export function t(english: MessageKey, values?: Record<string, string | number>): string {
  const text = current === "en" ? english : (CATALOGS[current][english] ?? english);
  if (values === undefined) return text;
  return text.replace(/\{(\w+)\}/gu, (match, name: string) => (name in values ? String(values[name]) : match));
}
