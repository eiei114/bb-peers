// Copied from shared/language.ts by scripts/sync-shared.mjs. Edit that file, then run npm run sync-shared.
// Which language the plugin's own text is in: the one picked in the plugin's
// settings, or else the system's when it is one of these, or else English.
// Shared by server.ts (which defines the setting) and the app (which reads it).

export const LANGUAGES = ["en", "ja", "zh-CN", "zh-TW", "ko", "es", "fr", "de"] as const;
export type Language = (typeof LANGUAGES)[number];

const LANGUAGE_NAMES: Record<Language, string> = {
  en: "English",
  ja: "日本語",
  "zh-CN": "简体中文",
  "zh-TW": "繁體中文",
  ko: "한국어",
  es: "Español",
  fr: "Français",
  de: "Deutsch",
};

/** The Language setting: "auto" or one of LANGUAGES. */
export const languageSetting = {
  type: "select" as const,
  label: "Language",
  description:
    "The language of this plugin's text. Automatic follows your system's language, and uses English when it is not one of these.",
  options: ["auto", ...LANGUAGES] as string[],
  experimental_optionLabels: { auto: "Automatic (system language)", ...LANGUAGE_NAMES } as Record<string, string>,
  default: "auto",
};

/** The language for a BCP 47 tag such as "ja-JP" or "zh-Hant-TW", if it is one of ours. */
export function languageOfTag(tag: string): Language | null {
  const lower = tag.toLowerCase();
  if (lower.startsWith("zh")) return /hant|^zh-(tw|hk|mo)/u.test(lower) ? "zh-TW" : "zh-CN";
  const base = lower.split(/[-_]/u)[0];
  return LANGUAGES.find((language) => language === base) ?? null;
}

/** The first of the system's preferred languages that is one of ours, else English. */
export function systemLanguage(): Language {
  if (typeof navigator === "undefined") return "en";
  const tags = navigator.languages !== undefined && navigator.languages.length > 0 ? navigator.languages : [navigator.language];
  for (const tag of tags) {
    const found = typeof tag === "string" ? languageOfTag(tag) : null;
    if (found !== null) return found;
  }
  return "en";
}

/** The setting's language, or the system's for "auto" or anything unknown. */
export function resolveLanguage(setting: unknown): Language {
  return typeof setting === "string" && (LANGUAGES as readonly string[]).includes(setting)
    ? (setting as Language)
    : systemLanguage();
}
