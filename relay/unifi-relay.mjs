#!/usr/bin/env node
// unifi-relay: a tiny, dependency-free HTTP relay that lets Home Screens read
// UniFi Protect's sensor list from a console with a self-signed certificate.
//
//   Home Screens proxy ──http://127.0.0.1:8787──▶ unifi-relay ──https (pinned)──▶ UniFi console
//
// Why: the Home Screens plugin proxy verifies TLS certificates normally and so
// refuses the console's self-signed one. Instead of switching verification off,
// the relay pins the console's exact certificate by its SHA-256 fingerprint.
//
// What it allows: GET of the Protect sensor endpoints only. It forwards the
// X-API-Key header it receives and stores no secrets itself. It listens on
// 127.0.0.1 only by default.
//
// Configuration (environment variables, e.g. /etc/unifi-relay.env):
//   UNIFI_HOST          IP or hostname of the UniFi console (required)
//   UNIFI_PORT          HTTPS port on the console (default 443)
//   UNIFI_CERT_SHA256   console certificate fingerprint (required unless UNIFI_INSECURE=1)
//   UNIFI_INSECURE      "1" = accept any certificate (not recommended)
//   LISTEN_HOST         default 127.0.0.1
//   LISTEN_PORT         default 8787
//
// Helper:  node unifi-relay.mjs fingerprint <console-ip> [port]
//          prints the fingerprint to put in UNIFI_CERT_SHA256.

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const ALLOWED_PATH = /^\/proxy\/protect\/integration\/v1\/sensors(\/[A-Za-z0-9_-]{1,64})?\/?$/;
const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

function normFp(fp) {
  return String(fp || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// ─── fingerprint helper ──────────────────────────────────────────────────────

function printFingerprint(host, port) {
  if (!host) {
    console.error('Usage: node unifi-relay.mjs fingerprint <console-ip> [port]');
    process.exit(2);
  }
  const sock = tls.connect({ host, port, servername: isIp(host) ? undefined : host, rejectUnauthorized: false }, () => {
    const cert = sock.getPeerCertificate();
    if (!cert || !cert.fingerprint256) {
      console.error('No certificate received from', host);
      process.exit(1);
    }
    console.log(`Subject : ${cert.subject?.CN ?? '?'}`);
    console.log(`Valid   : ${cert.valid_from} → ${cert.valid_to}`);
    console.log(`SHA-256 : ${cert.fingerprint256}`);
    console.log('');
    console.log(`UNIFI_CERT_SHA256=${cert.fingerprint256}`);
    sock.end();
  });
  sock.setTimeout(8000, () => {
    console.error('Timeout connecting to', host);
    process.exit(1);
  });
  sock.on('error', (e) => {
    console.error('Error:', e.message);
    process.exit(1);
  });
}

function isIp(h) {
  return /^[0-9.]+$/.test(h) || h.includes(':');
}

// ─── upstream request with certificate pinning ───────────────────────────────

/**
 * Connects with TLS, checks the fingerprint, and only then hands the socket to
 * the HTTP client, so the API key is never written to an unverified peer.
 */
function pinnedConnection(cfg) {
  return (opts, oncreate) => {
    const sock = tls.connect({
      host: cfg.host,
      port: cfg.port,
      servername: isIp(cfg.host) ? undefined : cfg.host,
      rejectUnauthorized: false, // chain can't validate (self-signed); we pin instead
    });
    let done = false;
    const finish = (err, s) => {
      if (done) return;
      done = true;
      oncreate(err, s);
    };
    sock.once('secureConnect', () => {
      if (cfg.insecure) return finish(null, sock);
      const got = normFp(sock.getPeerCertificate()?.fingerprint256);
      if (got && got === cfg.fingerprint) return finish(null, sock);
      sock.destroy();
      const e = new Error(
        `Console certificate does not match UNIFI_CERT_SHA256 (got ${got.match(/.{2}/g)?.join(':') ?? 'none'}). ` +
          'Was the certificate renewed? Run install-relay.sh (or the "fingerprint" command) again.',
      );
      e.code = 'ECERTPIN';
      finish(e);
    });
    sock.once('error', (err) => finish(err));
    return undefined; // tells http to wait for oncreate
  };
}

function fetchUpstream(cfg, path, apiKey) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: cfg.host,
        port: cfg.port,
        method: 'GET',
        path,
        createConnection: pinnedConnection(cfg),
        headers: {
          Accept: 'application/json',
          'X-API-Key': apiKey,
          Host: cfg.host,
        },
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY_BYTES) {
            req.destroy(new Error('Response from UniFi is too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 502,
            contentType: res.headers['content-type'] || 'application/json',
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('Timeout talking to the UniFi console')));
    req.on('error', reject);
    req.end();
  });
}

// ─── server ──────────────────────────────────────────────────────────────────

// Relay-made errors carry "source": "relay" in the body (the Home Screens
// proxy passes the body and status through, but not custom headers), so the
// plugin can tell "relay can't reach UniFi" from "UniFi said no".
function sendJson(res, status, obj, relayError = false) {
  const body = JSON.stringify(relayError ? { ...obj, source: 'relay' } : obj);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  res.writeHead(status, headers);
  res.end(body);
}

export function createRelay(cfg) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://relay.local');

    if (url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, upstream: `${cfg.host}:${cfg.port}`, pinned: !cfg.insecure });
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Only GET is allowed' }, true);
    if (!ALLOWED_PATH.test(url.pathname)) return sendJson(res, 404, { error: 'Path not allowed by unifi-relay' }, true);

    const apiKey = req.headers['x-api-key'];
    if (typeof apiKey !== 'string' || !apiKey.trim()) {
      return sendJson(res, 401, { error: 'Missing X-API-Key (is the API key saved in the plugin?)' }, true);
    }

    try {
      const up = await fetchUpstream(cfg, url.pathname, apiKey.trim());
      if (up.status >= 400) log(`UniFi answered ${up.status} for ${url.pathname}`);
      res.writeHead(up.status, { 'Content-Type': up.contentType, 'Cache-Control': 'no-store' });
      res.end(up.body);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      log('Error talking to UniFi:', msg);
      sendJson(res, e && e.code === 'ECERTPIN' ? 495 : 502, { error: msg }, true);
    }
  });
}

export function readConfig(env = process.env) {
  const host = (env.UNIFI_HOST || '').trim();
  const port = Number(env.UNIFI_PORT || 443);
  const insecure = env.UNIFI_INSECURE === '1';
  const fingerprint = normFp(env.UNIFI_CERT_SHA256);
  const listenHost = (env.LISTEN_HOST || '127.0.0.1').trim();
  const listenPort = Number(env.LISTEN_PORT || 8787);
  const problems = [];
  if (!host) problems.push('UNIFI_HOST is missing');
  if (!insecure && fingerprint.length !== 64) problems.push('UNIFI_CERT_SHA256 is missing or invalid (or set UNIFI_INSECURE=1)');
  return { host, port, insecure, fingerprint, listenHost, listenPort, problems };
}

// ─── main ────────────────────────────────────────────────────────────────────

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('unifi-relay.mjs');
if (isMain) {
  if (process.argv[2] === 'fingerprint') {
    printFingerprint(process.argv[3], Number(process.argv[4] || 443));
  } else {
    const cfg = readConfig();
    if (cfg.problems.length) {
      console.error('unifi-relay cannot start:\n  - ' + cfg.problems.join('\n  - '));
      process.exit(1);
    }
    if (cfg.insecure) log('WARNING: UNIFI_INSECURE=1, the certificate is not checked.');
    createRelay(cfg).listen(cfg.listenPort, cfg.listenHost, () => {
      log(`unifi-relay listening on http://${cfg.listenHost}:${cfg.listenPort} → https://${cfg.host}:${cfg.port}${cfg.insecure ? '' : ' (certificate pinned)'}`);
    });
  }
}
