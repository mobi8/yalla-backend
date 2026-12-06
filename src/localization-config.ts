import { createHash } from 'node:crypto';
import { z } from 'zod';

const legacyLocales = ['en', 'ru', 'pt-BR', 'es-419', 'id', 'tr', 'ko', 'ja', 'de', 'fr', 'ar', 'hi'] as const;
export const chineseLocales = ['zh-Hans', 'zh-Hant'] as const;
export const locales = [...legacyLocales, ...chineseLocales] as const;
export const localeSchema = z.enum(locales);
export type Locale = z.infer<typeof localeSchema>;
export const fontIds = ['lilita-one', 'liberation-sans', 'noto-sans-black', 'noto-sans-kr-black', 'noto-sans-jp-black', 'noto-sans-sc-black', 'noto-sans-tc-black', 'noto-sans-arabic-black'] as const;
const font = z.enum(fontIds);
const language = z.strictObject({ enabled: z.boolean(), font, fallbacks: z.array(font).max(4) })
  .refine(value => !value.fallbacks.includes(value.font) && new Set(value.fallbacks).size === value.fallbacks.length,
    { path: ['fallbacks'], message: 'Fallback fonts must be distinct and exclude the primary font.' });
const key = z.string().regex(/^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/).max(128);
export const invalidArabicCopy = /[\u061c\u0660-\u0669\u06f0-\u06f9\u200e\u200f\u202a-\u202e\u2066-\u2069\ufb50-\ufdff\ufe70-\ufeff]/;
export const worldNameKeyPattern = /^world\.([a-z0-9-]+)\.name$/;
const entry = z.strictObject({ category: z.string().trim().min(1).max(64),
  copy: z.partialRecord(localeSchema, z.string().trim().min(1).max(2000)).and(z.object({ en: z.string() })),
  sourceByLocale: z.partialRecord(localeSchema, z.string().min(1).max(100)).optional() });

export function copyFormat(value: string): string | undefined {
  const variables = new Set<string>();
  const stack: string[] = [];
  for (const match of value.matchAll(/\{[^{}]*\}|[{}]|<[^<>]*>|[<>]/g)) {
    const token = match[0];
    if (/^\{[a-zA-Z][a-zA-Z0-9_]*\}$/.test(token)) variables.add(token);
    else if (token === '<b>') stack.push('b');
    else if (token === '<i>') stack.push('i');
    else if (/^<color=#[0-9a-f]{6}(?:[0-9a-f]{2})?>$/i.test(token)) stack.push('color');
    else if (/^<size=(?:[5-9][0-9]|1[0-9][0-9]|200)%>$/.test(token)) stack.push('size');
    else if (token === '<br>' || token === '<br/>') continue;
    else if (/^<\/(?:b|i|color|size)>$/.test(token) && stack.pop() === token.slice(2, -1)) continue;
    else return undefined;
  }
  return stack.length ? undefined : [...variables].sort().join(',');
}

export const localizationConfigSchema = z.strictObject({
  languages: z.partialRecord(localeSchema, language).transform((values, context) => {
    for (const locale of legacyLocales) {
      if (!values[locale]) context.addIssue({ code: 'custom', path: [locale], message: 'Existing locale configuration is required.' });
    }
    if (context.issues.length) return z.NEVER;
    return {
      ...values,
      'zh-Hans': values['zh-Hans'] ?? { enabled: false, font: 'noto-sans-sc-black', fallbacks: ['liberation-sans'] },
      'zh-Hant': values['zh-Hant'] ?? { enabled: false, font: 'noto-sans-tc-black', fallbacks: ['liberation-sans'] },
    } as Record<Locale, z.infer<typeof language>>;
  }),
  entries: z.record(key, entry),
}).superRefine(({ languages, entries }, context) => {
  if (!languages.en.enabled || languages.ar.enabled || languages.hi.enabled)
    context.addIssue({ code: 'custom', path: ['languages'], message: 'English is required. Arabic and Hindi remain disabled until rendering is verified.' });
  for (const [id, { copy, sourceByLocale }] of Object.entries(entries)) {
    if (sourceByLocale && (!worldNameKeyPattern.test(id) || Object.keys(sourceByLocale).some(locale =>
      locale === 'en' || copy[locale as Locale] === undefined)))
      context.addIssue({ code: 'custom', path: ['entries', id, 'sourceByLocale'], message: 'Review sources require an existing world name translation.' });
    const notification = /^notification\.([a-z_]+)\.(title|body|fallback)$/.exec(id);
    for (const [locale, value] of Object.entries(copy)) {
      const format = copyFormat(value);
      if (locale === 'ar' && invalidArabicCopy.test(value))
        context.addIssue({ code: 'custom', path: ['entries', id, 'copy', locale], message: 'Use logical Arabic text and ASCII digits 0-9.' });
      if (notification && (/[<>]/.test(value) || value.length > (notification[2] === 'title' ? 120 : 500)))
        context.addIssue({ code: 'custom', path: ['entries', id, 'copy', locale], message: 'Push copy must be plain text and within its title or body limit.' });
      if (format === undefined || format !== copyFormat(copy.en))
        context.addIssue({ code: 'custom', path: ['entries', id, 'copy', locale], message: 'Invalid TMP tags or mismatched variables.' });
    }
  }
});

export type LocalizationConfig = z.infer<typeof localizationConfigSchema>;

export function localizationPack(config: LocalizationConfig, locale: Locale) {
  const strings = Object.fromEntries(Object.entries(config.entries).sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([id, { copy, sourceByLocale }]) => copy[locale] === undefined ||
      (sourceByLocale?.[locale] !== undefined && sourceByLocale[locale] !== copy.en) ? [] : [[id, copy[locale]]]));
  const worldNameSources = Object.fromEntries(Object.keys(strings).filter(id => worldNameKeyPattern.test(id))
    .map(id => [id, config.entries[id]!.copy.en]));
  const { font, fallbacks } = config.languages[locale];
  const pack = { locale, font, fallbacks, strings, worldNameSources };
  return { ...pack, version: createHash('sha256').update(JSON.stringify(pack)).digest('hex') };
}
