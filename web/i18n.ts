export type Message = { key: string; vars?: Record<string, unknown> };
export type Translations = { language: string; direction: 'ltr' | 'rtl'; texts: Record<string, string>; languages: { code: string; name: string }[]; cookie: string };
let catalog: Translations = { language: 'en', direction: 'ltr', texts: {}, languages: [], cookie: '' };
const data = typeof document !== 'undefined' && document.querySelector('#tuxee-i18n');
if (data?.textContent) catalog = JSON.parse(data.textContent);

let dateTimeFormatter: Intl.DateTimeFormat | undefined;

export function translations() { return catalog; }
export function setTranslations(value: Translations) {
    catalog = value;
    dateTimeFormatter = undefined;
    if (typeof document !== 'undefined') {
        document.documentElement.lang = value.language;
        document.documentElement.dir = value.direction;
    }
}
export function t(key: string, vars: Record<string, unknown> = {}): string {
    const template = Object.hasOwn(catalog.texts, key) ? catalog.texts[key] : undefined;
    const missing = () => `[!${key}${Object.keys(vars).sort().map(name => ` ${name}=${JSON.stringify(vars[name])}`).join('')}]`;
    if (template === undefined) return missing();
    let valid = true;
    const text = template.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_, name: string) => {
        if (!Object.hasOwn(vars, name)) { valid = false; return ''; }
        const value = vars[name];
        if (isMoment(value)) return formatDateTime(value.time);
        return isMessage(value) ? t(value.key, value.vars) : String(value);
    });
    return valid ? text : missing();
}
// A {time: RFC 3339} variable renders as a date and time in the session language.
function isMoment(value: unknown): value is { time: string } {
    return !!value && typeof value === 'object' && 'time' in value && typeof value.time === 'string' && Object.keys(value).length === 1 && !Number.isNaN(Date.parse(value.time));
}
function isMessage(value: unknown): value is Message {
    return !!value && typeof value === 'object' && 'key' in value && typeof value.key === 'string';
}
export function errorText(value: { text?: Message; error?: string; message?: string }): string {
    return value.text ? t(value.text.key, value.text.vars) : t('error.detail', { detail: value.error || value.message || '' });
}
export function locale() {
    try { return Intl.getCanonicalLocales(catalog.language)[0] || 'en'; } catch { return 'en'; }
}
export function formatDateTime(value: string) {
    dateTimeFormatter ??= new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short' });
    return dateTimeFormatter.format(new Date(value));
}
