// Copied from shared/i18n.ts by scripts/sync-shared.mjs. Edit that file, then run npm run sync-shared.
// The language state each plugin's text follows. A plugin wraps `apply` in a
// hook that reads its settings (see plugins/*/lib/i18n.ts); this file imports
// no packages, so a plugin can bundle it from outside its own directory.
import { resolveLanguage, type Language } from "./language";

export interface LanguageState {
  /** The language the text is in now, as a BCP 47 tag for Intl. */
  current(): Language;
  /** Follow the plugin's settings values (undefined while they load). */
  apply(values: Record<string, unknown> | undefined): Language;
}

/**
 * Start in the last setting seen (kept under `cacheKey`), so the text is in
 * the right language before the settings load.
 */
export function createLanguageState(cacheKey: string): LanguageState {
  let setting = "auto";
  try {
    setting = window.localStorage.getItem(cacheKey) ?? "auto";
  } catch {
    // no storage: follow the system until the settings load
  }
  let current = resolveLanguage(setting);
  let remembered: string | null = null;
  return {
    current: () => current,
    apply(values) {
      if (values === undefined) return current;
      const next = typeof values.language === "string" ? values.language : "auto";
      current = resolveLanguage(next);
      if (remembered !== next) {
        remembered = next;
        try {
          window.localStorage.setItem(cacheKey, next);
        } catch {
          // only a head start for the next load
        }
      }
      return current;
    },
  };
}

/** Fill "{name}" placeholders. */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => (name in values ? String(values[name]) : match));
}

/** "In 3 hours", "3時間後", "Dans 3 heures": a time from now, as a label. */
export function relativeIn(language: Language, amount: number, unit: "minute" | "hour" | "day"): string {
  let text = new Intl.RelativeTimeFormat(language, { numeric: "always" }).format(amount, unit);
  // CJK reads tighter without the space after the number.
  if (language === "ja" || language.startsWith("zh")) text = text.replace(/(\d)\s+/gu, "$1");
  return text.charAt(0).toLocaleUpperCase(language) + text.slice(1);
}
