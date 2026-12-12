import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  normalizeSensor,
  normalizeSensors,
  selectSensors,
  sortSensors,
  computeState,
  readSettings,
  getSensors,
  toEpochMs,
  _resetCache,
  FetchError,
  SENSORS_PATH,
} from './unifi';

// Shapes follow the Protect Integration API's GET /v1/sensors response.
const door = {
  id: '65A1B2C3D4E5F60718293A4B',
  modelKey: 'sensor',
  state: 'CONNECTED',
  name: 'Hoveddør',
  mountType: 'door',
  batteryStatus: { percentage: 88, isLow: false },
  isOpened: false,
  openStatusChangedAt: 1765400000000,
};
const kitchenWindow = { ...door, id: 'aa01', name: 'Køkkenvindue', mountType: 'window', isOpened: true, openStatusChangedAt: '2026-12-11T10:00:00Z' };
const garage = { ...door, id: 'aa02', name: 'Garageport', mountType: 'garage', isOpened: false, state: 'DISCONNECTED' };
const envSensor = { ...door, id: 'aa03', name: 'Stue klima', mountType: 'none', isOpened: false };
const lowBatt = { ...door, id: 'aa04', name: 'Bagdør', batteryStatus: { percentage: 7, isLow: true } };

function sdk(impl: (opts: any) => Promise<Response>) {
  (globalThis as any).window = {
    __HS_SDK__: { pluginFetch: vi.fn((_id: string, opts: any) => impl(opts)), locale: 'da-DK' },
  };
  return (globalThis as any).window.__HS_SDK__.pluginFetch as ReturnType<typeof vi.fn>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('normalize', () => {
  it('maps open/closed/offline', () => {
    expect(normalizeSensor(door)!.status).toBe('closed');
    expect(normalizeSensor(kitchenWindow)!.status).toBe('open');
    expect(normalizeSensor(garage)!.status).toBe('offline');
    expect(normalizeSensor({ id: 'x', name: 'y', mountType: 'door' })!.status).toBe('unknown');
  });
  it('parses timestamps in several shapes', () => {
    expect(toEpochMs(1765400000000)).toBe(1765400000000);
    expect(toEpochMs(1765400000)).toBe(1765400000000);
    expect(toEpochMs('2026-12-11T10:00:00Z')).toBe(Date.parse('2026-12-11T10:00:00Z'));
    expect(toEpochMs(null)).toBeNull();
  });
  it('reads battery', () => {
    const s = normalizeSensor(lowBatt)!;
    expect(s.batteryLow).toBe(true);
    expect(s.batteryPct).toBe(7);
  });
  it('rejects non-list payloads', () => {
    expect(() => normalizeSensors({ foo: 1 })).toThrow();
    expect(normalizeSensors({ data: [door] })).toHaveLength(1);
  });
});

describe('selection', () => {
  const all = normalizeSensors([door, kitchenWindow, garage, envSensor, lowBatt]);
  it('excludes sensors without a contact mount type by default', () => {
    expect(selectSensors(all).map((s) => s.name)).not.toContain('Stue klima');
    expect(selectSensors(all, { includeUnmounted: true }).map((s) => s.name)).toContain('Stue klima');
  });
  it('filters by type and hidden names', () => {
    expect(selectSensors(all, { mountTypes: ['window'] }).map((s) => s.name)).toEqual(['Køkkenvindue']);
    expect(selectSensors(all, { hiddenNames: ['hoveddør'] }).map((s) => s.name)).not.toContain('Hoveddør');
  });
  it('sorts open, then offline, then closed by name', () => {
    expect(sortSensors(selectSensors(all)).map((s) => s.name)).toEqual(['Køkkenvindue', 'Garageport', 'Bagdør', 'Hoveddør']);
  });
});

describe('shared state', () => {
  it('summarizes', () => {
    const st = computeState(normalizeSensors([door, kitchenWindow, garage, envSensor]));
    expect(st.any_open).toBe('true');
    expect(st.open_count).toBe('1');
    expect(st.open_names).toBe('Køkkenvindue');
    expect(st.any_offline).toBe('true');
    expect(st.status).toBe('open');
    expect(st['sensor.65a1b2c3d4e5f60718293a4b']).toBe('closed');
    expect(Object.keys(st).every((k) => /^[a-z0-9_:.-]+$/.test(k))).toBe(true);
  });
  it('reports ok only when all closed and online', () => {
    expect(computeState(normalizeSensors([door])).status).toBe('ok');
    expect(computeState(normalizeSensors([door, garage])).status).toBe('problem');
  });
});

describe('settings', () => {
  it('defaults and clamps', () => {
    expect(readSettings({})).toEqual({ relayUrl: 'http://127.0.0.1:8787', pollSeconds: 5 });
    expect(readSettings({ relayUrl: 'http://127.0.0.1:9000/', pollSeconds: 1 })).toEqual({ relayUrl: 'http://127.0.0.1:9000', pollSeconds: 2 });
  });
});

describe('getSensors', () => {
  beforeEach(() => _resetCache());
  const settings = { relayUrl: 'http://127.0.0.1:8787', pollSeconds: 5 };

  it('calls the relay with the key injected server-side', async () => {
    const f = sdk(async () => json([door]));
    const snap = await getSensors(settings, 1000);
    expect(snap.sensors[0].name).toBe('Hoveddør');
    const opts = f.mock.calls[0][1];
    expect(opts.url).toBe('http://127.0.0.1:8787' + SENSORS_PATH);
    expect(opts.secretInjections.header['X-API-Key']).toBe('{{api_key}}');
    expect(opts.cacheTtlMs).toBe(4500);
  });

  it('shares one request between concurrent callers and reuses a fresh snapshot', async () => {
    const f = sdk(async () => json([door]));
    await Promise.all([getSensors(settings, 1000), getSensors(settings, 1000), getSensors(settings, 1000)]);
    await getSensors(settings, 60000);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('classifies errors', async () => {
    const cases: [Response, string][] = [
      [json({ error: 'Unauthorized' }, 401), 'auth'],
      [json({ error: 'Forbidden' }, 403), 'auth'],
      [json({ error: 'Upstream domain not in plugin allowedDomains' }, 403), 'proxy'],
      [json({ error: 'Plugin proxy request failed' }, 500), 'proxyFailed'],
      [json({ error: 'certifikat matcher ikke', source: 'relay' }, 495), 'relay'],
      [json({ error: 'Mangler X-API-Key', source: 'relay' }, 401), 'proxy'],
      [new Response('<html>', { status: 200 }), 'format'],
    ];
    for (const [res, kind] of cases) {
      _resetCache();
      sdk(async () => res);
      const err = await getSensors(settings, 0).catch((e) => e);
      expect(err).toBeInstanceOf(FetchError);
      expect((err as FetchError).kind, `${res.status}`).toBe(kind);
    }
  });
});
