// Peers' text in the language from Settings → Plugins → Peers → Language, or
// the system's (English when it is not one we have).
import { useSettings } from "@get-bb/plugin-sdk/app";
import { createLanguageState, fill } from "../../../shared/i18n";
import type { Language } from "../../../shared/language";
import { de } from "./messages/de";
import { es } from "./messages/es";
import { fr } from "./messages/fr";
import { ja } from "./messages/ja";
import type { Catalog, MessageKey } from "./messages/keys";
import { ko } from "./messages/ko";
import { zhCn } from "./messages/zh-cn";
import { zhTw } from "./messages/zh-tw";

const CATALOGS: Record<Exclude<Language, "en">, Catalog> = { ja, "zh-CN": zhCn, "zh-TW": zhTw, ko, es, fr, de };

const state = createLanguageState("peers:language");

/** The language the text is in now, as a BCP 47 tag for Intl. */
export const language = state.current;

/**
 * Follow the Language setting. Call it at the top of each surface, before
 * anything calls t(), so a change re-renders the surface in the new language.
 */
export function useLanguage(): Language {
  return state.apply(useSettings().values);
}

/** The text in the current language, with "{name}" placeholders filled in. */
export function t(english: MessageKey, values?: Record<string, string | number>): string {
  const current = state.current();
  const text = current === "en" ? english : (CATALOGS[current][english] ?? english);
  return values === undefined ? text : fill(text, values);
}
