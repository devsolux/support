export const UI_LOCALES = ['en', 'de', 'tr', 'es', 'fr', 'ar', 'uk', 'ru'] as const;
export type UiLocale = (typeof UI_LOCALES)[number];
/** The saved choice. Automatic follows the operating system and is never a language itself. */
export const LOCALE_PREFERENCES = ['auto', ...UI_LOCALES] as const;
export type LocalePreference = (typeof LOCALE_PREFERENCES)[number];
/** The names in the language selector. They are the same in every interface language. */
export const UI_LANGUAGE_NAMES: Record<UiLocale, string> = {
  en: 'English',
  de: 'Deutsch',
  tr: 'Türkçe',
  es: 'Español (España)',
  fr: 'Français',
  ar: 'العربية',
  uk: 'Українська',
  ru: 'Русский',
};
export const PROVIDERS = ['openai', 'anthropic', 'openrouter'] as const;
export type AiProvider = (typeof PROVIDERS)[number];
export type AiAction = 'summarize' | 'improve' | 'translate';
export type Theme = 'system' | 'light' | 'dark';
export type CredentialStatus = 'saved' | 'missing' | 'locked';
export const SPEECH_LANGUAGES = [
  'en',
  'ru',
  'uk',
  'es',
  'fr',
  'de',
  'ja',
  'ko',
  'pt',
  'it',
  'nl',
  'pl',
  'cs',
  'sk',
  'hu',
  'ro',
  'bg',
  'hr',
  'sr',
  'sl',
  'bs',
  'mk',
  'el',
  'tr',
  'da',
  'sv',
  'no',
  'fi',
  'et',
  'lv',
  'lt',
  'be',
  'hi',
  'bn',
  'ta',
  'te',
  'kn',
  'mr',
  'id',
  'ms',
  'vi',
  'tl',
  'ca',
  'ar',
  'multi',
] as const;
export type SpeechLanguage = (typeof SPEECH_LANGUAGES)[number];
export const LANGUAGE_NAMES: Record<SpeechLanguage, string> = {
  en: 'English',
  de: 'Deutsch',
  tr: 'Türkçe',
  es: 'Español',
  fr: 'Français',
  uk: 'Українська',
  ru: 'Русский',
  ja: '日本語',
  ko: '한국어',
  pt: 'Português',
  it: 'Italiano',
  nl: 'Nederlands',
  pl: 'Polski',
  cs: 'Čeština',
  sk: 'Slovenčina',
  hu: 'Magyar',
  ro: 'Română',
  bg: 'Български',
  hr: 'Hrvatski',
  sr: 'Српски',
  sl: 'Slovenščina',
  bs: 'Bosanski',
  mk: 'Македонски',
  el: 'Ελληνικά',
  da: 'Dansk',
  sv: 'Svenska',
  no: 'Norsk',
  fi: 'Suomi',
  et: 'Eesti',
  lv: 'Latviešu',
  lt: 'Lietuvių',
  be: 'Беларуская',
  hi: 'हिन्दी',
  bn: 'বাংলা',
  ta: 'தமிழ்',
  te: 'తెలుగు',
  kn: 'ಕನ್ನಡ',
  mr: 'मराठी',
  id: 'Bahasa Indonesia',
  ms: 'Bahasa Melayu',
  vi: 'Tiếng Việt',
  tl: 'Filipino',
  ca: 'Català',
  ar: 'العربية',
  multi: 'Multilingual',
};
export const PROVIDER_NAMES: Record<AiProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
};
export const MAX_TEXT_BYTES = 200_000;
export const MAX_AI_INPUT_BYTES = 48_000;

export interface AiSettings {
  enabled: boolean;
  provider: AiProvider;
  openai_model: string;
  anthropic_model: string;
  openrouter_model: string;
}
export interface Settings {
  schema_version: 1;
  ui_locale: LocalePreference;
  theme: Theme;
  speech_language: SpeechLanguage;
  model_id: string | null;
  audio_device: string | null;
  auto_copy: boolean;
  close_to_tray: boolean;
  speech_threshold: number;
  ai: AiSettings;
}
export interface Note {
  id: string;
  title: string;
  text: string;
  ai_text: string;
  ai_source: string | null;
  warning: string | null;
  pinned: boolean;
  archived: boolean;
  created_at: number;
  updated_at: number;
  revision: number;
}
export interface ModelInfo {
  id: string;
  name: string;
  size_bytes: number;
  multilingual: boolean;
}
export interface AppError {
  code: string;
  message: string;
}
export interface RecordingSnapshot {
  revision: number;
  phase: 'idle' | 'starting' | 'recording' | 'finalizing';
  session_id: string | null;
  note_id: string | null;
  level: number;
  elapsed_ms: number;
  error: AppError | null;
}
export interface Bootstrap {
  version: string;
  settings: Settings;
  notes: Note[];
  models: ModelInfo[];
  recording: RecordingSnapshot;
  credentials: Record<AiProvider, CredentialStatus>;
  supported_speech_languages: SpeechLanguage[];
  shortcut_available: boolean;
  ai_note_id: string | null;
}
export interface AiRequest {
  note_id: string;
  revision: number;
  provider: AiProvider;
  model: string;
  action: AiAction;
  target_language: string;
  consent: boolean;
}
