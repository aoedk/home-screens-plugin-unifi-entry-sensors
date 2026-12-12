import React from 'react';
import type {
  PluginComponentProps,
  StateProviderProps,
  SearchStateKeys,
  StateKeyDescriptor,
} from './hs-plugin';
import { hostFrameStyle } from './host-style';
import { tr, formatDuration, formatClock } from './i18n';
import {
  PLUGIN_ID,
  FetchError,
  type Sensor,
  type SensorStatus,
  type Summary,
  CONTACT_MOUNT_TYPES,
  STATIC_STATE_KEYS,
  computeState,
  getSensors,
  getSettings,
  lastSnapshot,
  overallStatus,
  parseNameList,
  readSettings,
  selectSensors,
  sensorStateKey,
  sortSensors,
  summarize,
} from './unifi';

// ─── Colors ──────────────────────────────────────────────────────────────────

const COLOR: Record<SensorStatus | 'ok' | 'warn', string> = {
  open: '#ef4444',
  closed: '#22c55e',
  offline: '#9ca3af',
  unknown: '#9ca3af',
  ok: '#22c55e',
  warn: '#f59e0b',
};

// ─── Icons (simple line drawings, sized in em) ───────────────────────────────

function Icon({ type, open, color }: { type: string | null; open: boolean; color: string }) {
  const common = {
    width: '1.25em',
    height: '1.25em',
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: color,
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    style: { flex: '0 0 auto' },
    'aria-hidden': true,
  };
  if (type === 'window') {
    return (
      <svg {...common}>
        <rect x="4" y="3" width="16" height="18" rx="1.5" />
        {open ? <path d="M4 3l7 3v15l-7-0" /> : <path d="M12 3v18M4 12h16" />}
      </svg>
    );
  }
  if (type === 'garage') {
    return (
      <svg {...common}>
        <path d="M3 21V9l9-5 9 5v12" />
        {open ? <path d="M7 21v-9h10v2" /> : <path d="M7 21v-9h10v9M7 15h10M7 18h10" />}
      </svg>
    );
  }
  // door (default)
  return (
    <svg {...common}>
      <path d="M3 21h18" />
      {open ? (
        <>
          <path d="M7 21V4h10v17" strokeDasharray="2 2" />
          <path d="M7 4l6 2v15l-6 0z" />
        </>
      ) : (
        <>
          <path d="M7 21V4h10v17" />
          <circle cx="14" cy="13" r="0.6" fill={color} />
        </>
      )}
    </svg>
  );
}

// ─── Polling hook ────────────────────────────────────────────────────────────

interface LiveData {
  sensors: Sensor[] | null;
  lastOk: number | null;
  error: FetchError | null;
  now: number;
  pollSeconds: number;
}

function useLiveSensors(): LiveData {
  const settings = getSettings();
  const { relayUrl, pollSeconds } = settings;
  const initial = lastSnapshot();
  const [state, setState] = React.useState<Omit<LiveData, 'now' | 'pollSeconds'>>({
    sensors: initial?.sensors ?? null,
    lastOk: initial?.at ?? null,
    error: null,
  });
  const [now, setNow] = React.useState(Date.now());

  React.useEffect(() => {
    let cancelled = false;
    const s = { relayUrl, pollSeconds };
    async function poll() {
      try {
        const snap = await getSensors(s, pollSeconds * 1000 - 250);
        if (!cancelled) setState({ sensors: snap.sensors, lastOk: snap.at, error: null });
      } catch (e) {
        if (cancelled) return;
        const err = e instanceof FetchError ? e : new FetchError(String(e), 'network');
        setState((prev) => ({ ...prev, error: err }));
      }
      if (!cancelled) setNow(Date.now());
    }
    poll();
    const id = setInterval(poll, pollSeconds * 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [relayUrl, pollSeconds]);

  // Keep "open for N min" moving even if nothing else changes.
  React.useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 20000);
    return () => clearInterval(id);
  }, []);

  return { ...state, now, pollSeconds };
}

function errorText(err: FetchError): string {
  switch (err.kind) {
    case 'auth':
      return tr('errAuth');
    case 'relay':
      return tr('errRelay', { m: err.message });
    case 'proxy':
      return tr('errProxy', { m: err.message });
    case 'proxyFailed':
      return tr('errProxyFailed');
    case 'format':
      return tr('errFormat', { m: err.message });
    default:
      return tr('errNetwork', { m: err.message });
  }
}

// ─── Display component ───────────────────────────────────────────────────────

function asBool(v: unknown, dflt: boolean): boolean {
  return typeof v === 'boolean' ? v : dflt;
}

function statusLabel(s: SensorStatus): string {
  return tr(s);
}

export default function UnifiEntrySensors({ config, style }: PluginComponentProps) {
  const live = useLiveSensors();

  const title = typeof config.title === 'string' && config.title.trim() ? config.title.trim() : tr('titleDefault');
  const showTitle = asBool(config.showTitle, true);
  const onlyOpen = asBool(config.onlyOpen, false);
  const showBattery = asBool(config.showBattery, true);
  const showDuration = asBool(config.showDuration, true);
  const compact = asBool(config.compact, false);
  const mountTypes = Array.isArray(config.mountTypes) && config.mountTypes.length
    ? (config.mountTypes as string[])
    : [...CONTACT_MOUNT_TYPES];

  const selected = React.useMemo(
    () =>
      live.sensors
        ? sortSensors(
            selectSensors(live.sensors, {
              mountTypes,
              includeUnmounted: asBool(config.includeUnmounted, false),
              hiddenNames: parseNameList(config.hiddenNames),
            }),
          )
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [live.sensors, mountTypes.join(','), config.includeUnmounted, config.hiddenNames],
  );

  const staleAfter = Math.max(live.pollSeconds * 3 * 1000, 30000);
  const stale = live.lastOk != null && live.now - live.lastOk > staleAfter;
  // Never claim "everything is closed" from data we can't vouch for.
  const trustworthy = selected != null && !live.error && !stale;

  const summary: Summary | null = selected ? summarize(selected) : null;

  let bannerColor = COLOR.unknown;
  let bannerText = tr('loading');
  if (summary && trustworthy) {
    const overall = overallStatus(summary);
    if (summary.total === 0) {
      bannerText = tr('noSensors');
      bannerColor = COLOR.warn;
    } else if (overall === 'open') {
      bannerColor = COLOR.open;
      bannerText = summary.open.length === 1 ? tr('oneOpen') : tr('manyOpen', { n: summary.open.length });
    } else if (overall === 'problem') {
      bannerColor = COLOR.warn;
      bannerText = tr('problems', { n: summary.offline.length + summary.unknown.length });
    } else {
      bannerColor = COLOR.ok;
      bannerText = tr('allClosed');
    }
  } else if (live.error || stale) {
    bannerColor = COLOR.warn;
    bannerText = tr('unknown');
  }

  const visible = selected ? (onlyOpen ? selected.filter((s) => s.status !== 'closed') : selected) : [];

  let note: string | null = null;
  if (live.error) note = errorText(live.error);
  else if (stale && live.lastOk) note = tr('stale', { t: formatClock(live.lastOk) });

  return (
    <div
      style={{
        ...hostFrameStyle(style),
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? '0.35em' : '0.6em',
        width: '100%',
        height: '100%',
        boxSizing: 'border-box',
        overflow: 'hidden',
      }}
    >
      {showTitle && (
        <div style={{ fontSize: '0.8em', opacity: 0.65, letterSpacing: '0.04em', textTransform: 'uppercase' }}>{title}</div>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '0.5em',
          padding: compact ? '0.35em 0.6em' : '0.55em 0.8em',
          borderRadius: '0.5em',
          background: bannerColor + '26',
          borderLeft: `0.3em solid ${bannerColor}`,
        }}
      >
        <span
          style={{
            width: '0.7em',
            height: '0.7em',
            borderRadius: '50%',
            background: bannerColor,
            flex: '0 0 auto',
            boxShadow: `0 0 0.6em ${bannerColor}`,
          }}
        />
        <span style={{ fontSize: compact ? '1.1em' : '1.35em', fontWeight: 650 }}>{bannerText}</span>
      </div>

      {note && <div style={{ fontSize: '0.72em', color: COLOR.warn, lineHeight: 1.3 }}>{note}</div>}

      {visible.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: compact ? '0.15em' : '0.3em',
            overflow: 'hidden',
            opacity: trustworthy ? 1 : 0.55,
          }}
        >
          {visible.map((s) => (
            <SensorRow key={s.id} s={s} now={live.now} showBattery={showBattery} showDuration={showDuration} compact={compact} />
          ))}
        </div>
      )}
    </div>
  );
}

function SensorRow({
  s,
  now,
  showBattery,
  showDuration,
  compact,
}: {
  s: Sensor;
  now: number;
  showBattery: boolean;
  showDuration: boolean;
  compact: boolean;
}) {
  const color = COLOR[s.status];
  const duration = showDuration && s.status === 'open' && s.changedAt ? tr('forDuration', { d: formatDuration(Math.max(0, now - s.changedAt)) }) : null;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '0.55em',
        padding: compact ? '0.1em 0' : '0.25em 0',
        borderBottom: compact ? 'none' : '1px solid rgba(255,255,255,0.07)',
      }}
    >
      <Icon type={s.mountType} open={s.status === 'open'} color={color} />
      <span style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {s.name}
      </span>
      {showBattery && s.batteryLow && (
        <span style={{ fontSize: '0.7em', color: COLOR.warn, whiteSpace: 'nowrap' }}>
          {tr('batteryLow')}
          {s.batteryPct != null ? ` ${s.batteryPct}%` : ''}
        </span>
      )}
      {duration && <span style={{ fontSize: '0.75em', opacity: 0.7, whiteSpace: 'nowrap' }}>{duration}</span>}
      <span
        style={{
          fontSize: '0.75em',
          fontWeight: 600,
          color,
          border: `1px solid ${color}`,
          borderRadius: '1em',
          padding: '0.1em 0.6em',
          whiteSpace: 'nowrap',
        }}
      >
        {statusLabel(s.status)}
      </span>
    </div>
  );
}

// ─── Shared-state provider ───────────────────────────────────────────────────
//
// Publishes plugin:unifi-entry-sensors:<key> so any module can be shown or
// hidden on it (Conditions), e.g. a red warning banner that only appears
// while something is open. Idle while nothing references a key.

export function StateProvider({ demandedKeys, settings }: StateProviderProps) {
  const prevKeys = React.useRef<string[]>([]);
  const outageSince = React.useRef<number | null>(null);
  const { relayUrl, pollSeconds } = readSettings(settings);

  React.useEffect(() => {
    if (demandedKeys.length === 0) return;
    let cancelled = false;
    const sdk = () => window.__HS_SDK__;

    async function poll() {
      try {
        const snap = await getSensors({ relayUrl, pollSeconds }, pollSeconds * 1000 - 250);
        if (cancelled) return;
        const values = computeState(snap.sensors);
        for (const key of demandedKeys) {
          const v = values[key];
          if (v !== undefined) sdk()?.publishState?.(PLUGIN_ID, key, v);
          // A per-sensor key whose sensor vanished: no longer known.
          else if (key.startsWith('sensor.')) sdk()?.clearState?.(PLUGIN_ID, key);
        }
        if (outageSince.current != null) {
          outageSince.current = null;
          sdk()?.reportProviderHealth?.(PLUGIN_ID, { ok: true });
        }
      } catch (e) {
        if (cancelled) return;
        if (outageSince.current == null) outageSince.current = Date.now();
        const msg = e instanceof FetchError ? errorText(e) : String(e);
        sdk()?.reportProviderHealth?.(PLUGIN_ID, { ok: false, message: msg, since: outageSince.current });
        // Don't leave "any_open=false" standing while we can't see the doors.
        for (const key of demandedKeys) {
          if (key === 'status') sdk()?.publishState?.(PLUGIN_ID, key, 'problem');
          else sdk()?.clearState?.(PLUGIN_ID, key);
        }
      }
    }

    poll();
    const id = setInterval(poll, pollSeconds * 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [demandedKeys, relayUrl, pollSeconds]);

  React.useEffect(() => {
    const removed = prevKeys.current.filter((k) => !demandedKeys.includes(k));
    removed.forEach((k) => window.__HS_SDK__?.clearState?.(PLUGIN_ID, k));
    prevKeys.current = demandedKeys;
  }, [demandedKeys]);

  return null;
}

// ─── Condition search (editor only) ──────────────────────────────────────────

const PREFIX = `plugin:${PLUGIN_ID}:`;

function staticDescriptors(): StateKeyDescriptor[] {
  const boolOpts = [
    { value: 'true', label: tr('yes') },
    { value: 'false', label: tr('no') },
  ];
  const map: Record<(typeof STATIC_STATE_KEYS)[number], StateKeyDescriptor> = {
    any_open: { key: PREFIX + 'any_open', label: tr('keyAnyOpen'), group: tr('groupSummary'), valueType: 'enum', valueOptions: boolOpts },
    open_count: { key: PREFIX + 'open_count', label: tr('keyOpenCount'), group: tr('groupSummary'), valueType: 'numeric' },
    open_names: { key: PREFIX + 'open_names', label: tr('keyOpenNames'), group: tr('groupSummary'), valueType: 'string' },
    any_offline: { key: PREFIX + 'any_offline', label: tr('keyAnyOffline'), group: tr('groupSummary'), valueType: 'enum', valueOptions: boolOpts },
    status: {
      key: PREFIX + 'status',
      label: tr('keyStatus'),
      group: tr('groupSummary'),
      valueType: 'enum',
      valueOptions: [
        { value: 'ok', label: tr('allClosed') },
        { value: 'open', label: tr('open') },
        { value: 'problem', label: tr('unknown') },
      ],
    },
  };
  return STATIC_STATE_KEYS.map((k) => map[k]);
}

export const searchStateKeys: SearchStateKeys = async (query, { limit, settings }) => {
  const q = (query ?? '').trim().toLowerCase();
  let results = staticDescriptors();

  try {
    const snap = await getSensors(readSettings(settings), 30000);
    const sensorDescs: StateKeyDescriptor[] = sortSensors(selectSensors(snap.sensors)).map((s) => ({
      key: PREFIX + sensorStateKey(s.id),
      label: s.name,
      group: tr('groupSensors'),
      valueType: 'enum',
      valueOptions: [
        { value: 'open', label: tr('open') },
        { value: 'closed', label: tr('closed') },
        { value: 'offline', label: tr('offline') },
        { value: 'unknown', label: tr('unknown') },
      ],
      currentValue: s.status,
    }));
    results = results.concat(sensorDescs);
  } catch {
    // Upstream unavailable: the summary keys still work.
  }

  if (q) {
    results = results.filter((d) => d.key.toLowerCase() === q || d.key.toLowerCase().includes(q) || d.label.toLowerCase().includes(q));
  }
  return results.slice(0, Math.max(1, limit));
};
