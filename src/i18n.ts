// Translation helper over the host SDK's translate().
//
// The host registers one dictionary per session under the namespace
// `plugin:unifi-entry-sensors` (from manifest `translations`, picked by the
// active locale's fallback chain) and returns the RAW KEY on any miss. The
// English strings below are both the source of truth for translations/en-US.json
// and the fallback for hosts without plugin i18n, tests, and keys missing
// from a partial dictionary, so a dotted key never shows on the display.

export const NAMESPACE = 'plugin:unifi-entry-sensors';

export const EN = {
  titleDefault: 'Doors & windows',
  allClosed: 'Everything is closed',
  oneOpen: '1 is open',
  manyOpen: '{n} are open',
  problems: 'Status unknown for {n}',
  noSensors: 'No door or window sensors found',
  open: 'Open',
  closed: 'Closed',
  offline: 'Offline',
  unknown: 'Unknown',
  forDuration: 'for {d}',
  batteryLow: 'Low battery',
  loading: 'Loading status…',
  stale: 'No update since {t}',
  errAuth: 'UniFi rejected the API key. Check the plugin secret.',
  errRelay: 'Cannot reach UniFi through the relay: {m}',
  errProxy: 'Home Screens refused the request: {m}',
  errProxyFailed: 'Could not fetch status. Is unifi-relay running on the Pi, and is the API key saved in the plugin?',
  errNetwork: 'Network error: {m}',
  errFormat: 'Unexpected response from UniFi: {m}',
  min: '{n} min',
  hour: '{n} h',
  hourMin: '{h} h {m} min',
  day: '{n} d',
  justNow: 'just now',
  yes: 'Yes',
  no: 'No',
  keyAnyOpen: 'Something is open',
  keyOpenCount: 'Number open',
  keyOpenNames: 'Names of open sensors',
  keyAnyOffline: 'A sensor is offline/unknown',
  keyStatus: 'Overall status (ok/open/problem)',
  groupSensors: 'Sensors',
  groupSummary: 'Summary',
};

export type StringKey = keyof typeof EN;

function interpolate(text: string, vars?: Record<string, string | number>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

export function tr(key: StringKey, vars?: Record<string, string | number>): string {
  const full = `${NAMESPACE}.${key}`;
  let translate: ((k: string, v?: Record<string, string | number>) => string) | undefined;
  try {
    translate = typeof window !== 'undefined' ? window.__HS_SDK__?.translate : undefined;
  } catch {
    translate = undefined;
  }
  if (translate) {
    const out = translate(full, vars);
    if (out && out !== full) return out;
  }
  return interpolate(EN[key] ?? key, vars);
}

export function activeLocale(): string | undefined {
  try {
    return window.__HS_SDK__?.locale;
  } catch {
    return undefined;
  }
}

export function formatDuration(ms: number): string {
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return tr('justNow');
  if (mins < 60) return tr('min', { n: mins });
  const h = Math.floor(mins / 60);
  if (h < 24) {
    const m = mins % 60;
    return m ? tr('hourMin', { h, m }) : tr('hour', { n: h });
  }
  return tr('day', { n: Math.floor(h / 24) });
}

export function formatClock(epochMs: number): string {
  try {
    return new Intl.DateTimeFormat(activeLocale(), { hour: '2-digit', minute: '2-digit' }).format(new Date(epochMs));
  } catch {
    const d = new Date(epochMs);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
}
