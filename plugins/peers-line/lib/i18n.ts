// The list's text in the language from Settings → Plugins → Peers Line →
// Language, or the system's (English when it is not one we have).
import { useSettings } from "@get-bb/plugin-sdk/app";
import { resolveLanguage, type Language } from "./language";
import { de } from "./messages/de";
import { en, type Messages } from "./messages/en";
import { es } from "./messages/es";
import { fr } from "./messages/fr";
import { ja } from "./messages/ja";
import { ko } from "./messages/ko";
import { zhCn } from "./messages/zh-cn";
import { zhTw } from "./messages/zh-tw";

const CATALOGS: Record<Language, Messages> = { en, ja, "zh-CN": zhCn, "zh-TW": zhTw, ko, es, fr, de };

/** The last setting seen, so the list starts in it before settings load. */
const CACHE_KEY = "peers-line:language";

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

/** The current language's text; English for anything it lacks. */
export const LABELS: Messages = new Proxy({} as Messages, {
  get: (_target, key: string) => (CATALOGS[current] as Record<string, string>)[key] ?? (en as Record<string, string>)[key],
});

/**
 * Follow the Language setting. Call it at the top of each surface, before
 * anything reads LABELS, so a change re-renders the surface in the new language.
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

/** Fill "{name}" placeholders. */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => (name in values ? String(values[name]) : match));
}

/** "In 3 hours", "3時間後", "dans 3 heures": a relative time from now, as a menu label. */
export function relativeIn(amount: number, unit: "minute" | "hour" | "day"): string {
  let text = new Intl.RelativeTimeFormat(current, { numeric: "always" }).format(amount, unit);
  // CJK reads tighter without the space after the number.
  if (current === "ja" || current.startsWith("zh")) text = text.replace(/(\d)\s+/gu, "$1");
  return text.charAt(0).toLocaleUpperCase(current) + text.slice(1);
}
