import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { createRelay, readConfig } from './unifi-relay.mjs';

// A fake UniFi console with a self-signed certificate.
let fake, fakePort, fp, seen = [];
const SENSORS = [{ id: 'abc', name: 'Hoveddør', mountType: 'door', isOpened: true, state: 'CONNECTED' }];

function startRelay(env) {
  const cfg = readConfig({ UNIFI_HOST: '127.0.0.1', UNIFI_PORT: String(fakePort), ...env });
  const srv = createRelay(cfg);
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}

async function get(port, path, key) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: key ? { 'X-API-Key': key } : {} });
  return { status: res.status, body: await res.json() };
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-unifi-'));
  execSync(
    `openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=unifi.local" -keyout ${dir}/k.pem -out ${dir}/c.pem 2>/dev/null`,
  );
  const cert = readFileSync(`${dir}/c.pem`);
  fp = new crypto.X509Certificate(cert).fingerprint256;
  fake = https.createServer({ key: readFileSync(`${dir}/k.pem`), cert }, (req, res) => {
    seen.push({ path: req.url, key: req.headers['x-api-key'] });
    if (req.headers['x-api-key'] !== 'good-key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(SENSORS));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  fakePort = fake.address().port;
});

afterAll(() => fake?.close());

describe('unifi-relay', () => {
  it('refuses to start without a pin', () => {
    expect(readConfig({ UNIFI_HOST: 'x' }).problems.length).toBe(1);
    expect(readConfig({ UNIFI_HOST: 'x', UNIFI_INSECURE: '1' }).problems.length).toBe(0);
  });

  it('forwards to the console when the certificate matches the pin', async () => {
    const { srv, port } = await startRelay({ UNIFI_CERT_SHA256: fp });
    const r = await get(port, '/proxy/protect/integration/v1/sensors', 'good-key');
    expect(r.status).toBe(200);
    expect(r.body).toEqual(SENSORS);
    // pin written in lowercase without colons works too
    srv.close();
    const { srv: s2, port: p2 } = await startRelay({ UNIFI_CERT_SHA256: fp.replace(/:/g, '').toLowerCase() });
    expect((await get(p2, '/proxy/protect/integration/v1/sensors', 'good-key')).status).toBe(200);
    s2.close();
  });

  it('passes UniFi auth errors through unchanged (not tagged as relay)', async () => {
    const { srv, port } = await startRelay({ UNIFI_CERT_SHA256: fp });
    const r = await get(port, '/proxy/protect/integration/v1/sensors', 'bad-key');
    expect(r.status).toBe(401);
    expect(r.body.source).toBeUndefined();
    srv.close();
  });

  it('never sends the API key to a console with a different certificate', async () => {
    const wrong = 'AA:'.repeat(31) + 'AA';
    const before = seen.length;
    const { srv, port } = await startRelay({ UNIFI_CERT_SHA256: wrong });
    const r = await get(port, '/proxy/protect/integration/v1/sensors', 'good-key');
    expect(r.status).toBe(495);
    expect(r.body.source).toBe('relay');
    expect(r.body.error).toMatch(/does not match/);
    expect(seen.length).toBe(before); // nothing reached the fake console
    srv.close();
  });

  it('only allows the sensors endpoint, GET, with a key', async () => {
    const { srv, port } = await startRelay({ UNIFI_CERT_SHA256: fp });
    expect((await get(port, '/proxy/protect/integration/v1/cameras', 'good-key')).status).toBe(404);
    expect((await get(port, '/proxy/protect/integration/v1/sensors/../cameras', 'good-key')).status).toBe(404);
    expect((await get(port, '/proxy/protect/integration/v1/sensors')).status).toBe(401);
    const post = await fetch(`http://127.0.0.1:${port}/proxy/protect/integration/v1/sensors`, { method: 'POST', headers: { 'X-API-Key': 'good-key' } });
    expect(post.status).toBe(405);
    expect((await get(port, '/health')).body.pinned).toBe(true);
    srv.close();
  });

  it('reports an unreachable console as a relay error', async () => {
    const cfg = readConfig({ UNIFI_HOST: '127.0.0.1', UNIFI_PORT: '1', UNIFI_CERT_SHA256: fp });
    const srv = createRelay(cfg);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const r = await get(srv.address().port, '/proxy/protect/integration/v1/sensors', 'good-key');
    expect(r.status).toBe(502);
    expect(r.body.source).toBe('relay');
    srv.close();
  });
});
