// The page's text in the language from Settings → Plugins → Peers Plugin Sync →
// Language, or the system's (English when it is not one we have).
import { useSettings } from "@get-bb/plugin-sdk/app";
import { createLanguageState, fill } from "./shared/i18n";
import type { Language } from "./shared/language";
import { de } from "./messages/de";
import { en, type Messages } from "./messages/en";
import { es } from "./messages/es";
import { fr } from "./messages/fr";
import { ja } from "./messages/ja";
import { ko } from "./messages/ko";
import { zhCn } from "./messages/zh-cn";
import { zhTw } from "./messages/zh-tw";

export { fill };

const CATALOGS: Record<Language, Messages> = { en, ja, "zh-CN": zhCn, "zh-TW": zhTw, ko, es, fr, de };

const state = createLanguageState("peers-plugin-sync:language");

/** The language the text is in now, as a BCP 47 tag for Intl. */
export const language = state.current;

/** The current language's text; English for anything it lacks. */
export const LABELS: Messages = new Proxy({} as Messages, {
  get: (_target, key: string) =>
    (CATALOGS[state.current()] as Record<string, string>)[key] ?? (en as Record<string, string>)[key],
});

/**
 * Follow the Language setting. Call it at the top of each surface, before
 * anything reads LABELS, so a change re-renders the surface in the new language.
 */
export function useLanguage(): Language {
  return state.apply(useSettings().values);
}
