// Data layer: fetches the sensor list from UniFi Protect's public Integration
// API through the Home Screens proxy, normalizes it, and derives the shared
// summary. No React in here, so it can be unit-tested on its own.

export const PLUGIN_ID = 'unifi-entry-sensors';
export const SENSORS_PATH = '/proxy/protect/integration/v1/sensors';

export const DEFAULT_RELAY_URL = 'http://127.0.0.1:8787';
export const DEFAULT_POLL_SECONDS = 5;
export const MIN_POLL_SECONDS = 2;

export type MountType = 'door' | 'window' | 'garage' | string;
export type SensorStatus = 'open' | 'closed' | 'offline' | 'unknown';

export interface Sensor {
  id: string;
  name: string;
  mountType: MountType | null;
  status: SensorStatus;
  /** Epoch ms of the last open/close change, if Protect reported one. */
  changedAt: number | null;
  batteryLow: boolean;
  batteryPct: number | null;
}

export interface PluginSettings {
  relayUrl: string;
  pollSeconds: number;
}

export function readSettings(raw: Record<string, unknown> | undefined | null): PluginSettings {
  const r = raw ?? {};
  const relay = typeof r.relayUrl === 'string' && r.relayUrl.trim() ? r.relayUrl.trim() : DEFAULT_RELAY_URL;
  const pollRaw = Number(r.pollSeconds);
  const poll = Number.isFinite(pollRaw) && pollRaw > 0 ? Math.max(MIN_POLL_SECONDS, pollRaw) : DEFAULT_POLL_SECONDS;
  return { relayUrl: relay.replace(/\/+$/, ''), pollSeconds: poll };
}

export function getSettings(): PluginSettings {
  let raw: Record<string, unknown> | undefined;
  try {
    raw = window.__HS_SDK__?.getPluginSettings?.(PLUGIN_ID);
  } catch {
    raw = undefined;
  }
  return readSettings(raw);
}

// ─── Normalization ───────────────────────────────────────────────────────────

/** Protect has been seen sending timestamps as epoch ms, epoch seconds, ISO
 *  strings, or null depending on firmware and payload path. */
export function toEpochMs(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return v < 1e11 ? v * 1000 : v;
  }
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return toEpochMs(n);
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export function normalizeSensor(raw: unknown): Sensor | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id : null;
  if (!id) return null;

  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : id;
  const mountType = typeof r.mountType === 'string' && r.mountType ? r.mountType.toLowerCase() : null;

  // `state` is CONNECTED / CONNECTING / DISCONNECTED. Some payloads only carry
  // the older `isConnected` boolean. Missing both: assume connected.
  const state = typeof r.state === 'string' ? r.state.toUpperCase() : null;
  const connected = state ? state === 'CONNECTED' : r.isConnected !== false;

  let status: SensorStatus;
  if (!connected) status = 'offline';
  else if (r.isOpened === true) status = 'open';
  else if (r.isOpened === false) status = 'closed';
  else status = 'unknown';

  const battery = (r.batteryStatus ?? null) as Record<string, unknown> | null;
  const pct = battery && typeof battery.percentage === 'number' ? battery.percentage : null;
  const batteryLow = !!battery && battery.isLow === true;

  return {
    id,
    name,
    mountType,
    status,
    changedAt: toEpochMs(r.openStatusChangedAt),
    batteryLow,
    batteryPct: pct,
  };
}

export function normalizeSensors(payload: unknown): Sensor[] {
  // The API returns a bare array; tolerate { data: [...] } too.
  const arr = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : null;
  if (!arr) throw new Error('not a list of sensors');
  return arr.map(normalizeSensor).filter((s): s is Sensor => s !== null);
}

// ─── Selection ───────────────────────────────────────────────────────────────

export const CONTACT_MOUNT_TYPES = ['door', 'window', 'garage'] as const;

export interface SelectionOptions {
  mountTypes?: string[];
  includeUnmounted?: boolean;
  hiddenNames?: string[];
}

/** Lines or commas → trimmed, lowercased names. */
export function parseNameList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (typeof v !== 'string') return [];
  return v.split(/[\n,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
}

export function isContactSensor(s: Sensor, opts: SelectionOptions = {}): boolean {
  const types = opts.mountTypes && opts.mountTypes.length ? opts.mountTypes : [...CONTACT_MOUNT_TYPES];
  if (s.mountType && types.includes(s.mountType)) return true;
  // A sensor with no contact mount type (e.g. an environmental UP-Sense) may
  // still report isOpened=false, which would read as a falsely reassuring
  // "closed". Only include those when the user asks for it.
  if (opts.includeUnmounted && (!s.mountType || s.mountType === 'none')) {
    return s.status !== 'unknown';
  }
  return false;
}

export function selectSensors(all: Sensor[], opts: SelectionOptions = {}): Sensor[] {
  const hidden = new Set((opts.hiddenNames ?? []).map((n) => n.toLowerCase()));
  return all.filter((s) => isContactSensor(s, opts) && !hidden.has(s.name.toLowerCase()));
}

function sortLocale(): string | undefined {
  try {
    return window.__HS_SDK__?.locale;
  } catch {
    return undefined;
  }
}

const STATUS_RANK: Record<SensorStatus, number> = { open: 0, offline: 1, unknown: 2, closed: 3 };

export function sortSensors(list: Sensor[]): Sensor[] {
  return [...list].sort((a, b) => {
    const d = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (d !== 0) return d;
    // Longest-open first among open sensors.
    if (a.status === 'open' && b.status === 'open' && a.changedAt && b.changedAt) {
      return a.changedAt - b.changedAt;
    }
    return a.name.localeCompare(b.name, sortLocale());
  });
}

// ─── Summary & shared state ──────────────────────────────────────────────────

export interface Summary {
  total: number;
  open: Sensor[];
  offline: Sensor[];
  unknown: Sensor[];
  batteryLow: Sensor[];
}

export function summarize(list: Sensor[]): Summary {
  return {
    total: list.length,
    open: list.filter((s) => s.status === 'open'),
    offline: list.filter((s) => s.status === 'offline'),
    unknown: list.filter((s) => s.status === 'unknown'),
    batteryLow: list.filter((s) => s.batteryLow),
  };
}

export const STATIC_STATE_KEYS = ['any_open', 'open_count', 'open_names', 'any_offline', 'status'] as const;
export const SENSOR_KEY_PREFIX = 'sensor.';

export function sensorStateKey(id: string): string {
  return SENSOR_KEY_PREFIX + id.toLowerCase().replace(/[^a-z0-9_:.-]/g, '_');
}

/** Overall status word for a condition: "ok" = everything closed and online. */
export function overallStatus(s: Summary): 'open' | 'problem' | 'ok' {
  if (s.open.length) return 'open';
  if (s.offline.length || s.unknown.length) return 'problem';
  return 'ok';
}

/** Every key this plugin can publish, computed from one sensor snapshot. */
export function computeState(all: Sensor[]): Record<string, string> {
  const contact = selectSensors(all);
  const sum = summarize(contact);
  let names = sum.open.map((s) => s.name).join(', ');
  if (names.length > 1000) names = names.slice(0, 997) + '...';
  const out: Record<string, string> = {
    any_open: String(sum.open.length > 0),
    open_count: String(sum.open.length),
    open_names: names,
    any_offline: String(sum.offline.length + sum.unknown.length > 0),
    status: overallStatus(sum),
  };
  for (const s of contact) out[sensorStateKey(s.id)] = s.status;
  return out;
}

// ─── Fetching (shared, deduplicated) ─────────────────────────────────────────

export class FetchError extends Error {
  constructor(message: string, public readonly kind: 'auth' | 'proxy' | 'proxyFailed' | 'relay' | 'network' | 'format', public readonly status?: number) {
    super(message);
  }
}

interface Snapshot {
  at: number;
  sensors: Sensor[];
}

let last: Snapshot | null = null;
let inflight: Promise<Snapshot> | null = null;
let inflightKey = '';

/** Exposed for tests. */
export function _resetCache(): void {
  last = null;
  inflight = null;
  inflightKey = '';
}

export function lastSnapshot(): Snapshot | null {
  return last;
}

async function readError(res: Response): Promise<{ msg: string; fromRelay: boolean }> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* ignore */
  }
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const msg = j.error ?? j.message ?? j.err;
    return {
      msg: typeof msg === 'string' && msg ? msg : res.statusText || `HTTP ${res.status}`,
      fromRelay: j.source === 'relay',
    };
  } catch {
    return { msg: text.slice(0, 200) || res.statusText || `HTTP ${res.status}`, fromRelay: false };
  }
}

async function doFetch(settings: PluginSettings): Promise<Snapshot> {
  const sdk = window.__HS_SDK__;
  if (!sdk?.pluginFetch) throw new FetchError('Home Screens SDK not ready yet', 'network');

  let res: Response;
  try {
    res = await sdk.pluginFetch(PLUGIN_ID, {
      url: settings.relayUrl + SENSORS_PATH,
      method: 'GET',
      headers: { Accept: 'application/json' },
      secretInjections: { header: { 'X-API-Key': '{{api_key}}' } },
      // Server-side cache shared by every module and the state provider.
      // Kept a bit under the poll interval so each poll sees fresh data.
      cacheTtlMs: Math.max(1000, settings.pollSeconds * 1000 - 500),
    });
  } catch (e) {
    throw new FetchError(e instanceof Error ? e.message : 'request failed', 'network');
  }

  if (!res.ok) {
    const { msg, fromRelay } = await readError(res);
    // The Home Screens proxy answers 500 "Plugin proxy request failed" both when
    // the api_key secret isn't saved and when nothing listens on the relay URL.
    if (res.status === 500 && /plugin proxy request failed/i.test(msg)) {
      throw new FetchError(msg, 'proxyFailed', res.status);
    }
    if (fromRelay) {
      // Relay-made 401 = no key reached it (secret not saved in the plugin).
      throw new FetchError(msg, res.status === 401 ? 'proxy' : 'relay', res.status);
    }
    // Anything else that is 401, or a 403 that isn't the Home Screens proxy's
    // own refusal, comes from UniFi rejecting the key.
    if (res.status === 401 || (res.status === 403 && !/allowedDomains|blocked address|secret|rate limit/i.test(msg))) {
      throw new FetchError(msg, 'auth', res.status);
    }
    if (/allowedDomains|blocked address|secret|rate limit/i.test(msg)) throw new FetchError(msg, 'proxy', res.status);
    throw new FetchError(msg, res.status >= 500 ? 'relay' : 'proxy', res.status);
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new FetchError('response was not valid JSON', 'format');
  }
  let sensors: Sensor[];
  try {
    sensors = normalizeSensors(json);
  } catch (e) {
    throw new FetchError(e instanceof Error ? e.message : 'unexpected response', 'format');
  }
  return { at: Date.now(), sensors };
}

/**
 * Returns a snapshot no older than `maxAgeMs`, sharing one in-flight request
 * between every caller (display modules + state provider).
 */
export async function getSensors(settings: PluginSettings, maxAgeMs: number): Promise<Snapshot> {
  const key = settings.relayUrl;
  if (last && inflightKey === key && Date.now() - last.at < maxAgeMs) return last;
  if (inflight && inflightKey === key) return inflight;
  inflightKey = key;
  const p = doFetch(settings);
  inflight = p;
  try {
    const snap = await p;
    if (inflightKey === key) last = snap;
    return snap;
  } finally {
    if (inflight === p) inflight = null;
  }
}
