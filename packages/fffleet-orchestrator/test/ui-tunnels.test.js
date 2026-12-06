import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { describeTunnel, formatTime } from '../ui/tunnel-model.js';
import { createOrchestrator } from '../src/orchestrator.js';

const base = { id: 'pi-1', port: 7100, fingerprint: 'SHA256:abc', keyExpiresAt: '2030-01-01T00:00:00.000Z', keyExpired: false, graceUntil: null, revoked: false, createdAt: '2026-01-01T00:00:00.000Z', connected: false };

describe('tunnel table model', () => {
  test('a live, connected enrolment is connected and can be revoked', () => {
    const d = describeTunnel({ ...base, connected: true });
    assert.equal(d.status, 'connected');
    assert.equal(d.revocable, true);
    assert.equal(d.port, 7100);
  });

  test('a live enrolment without a heartbeat is offline', () => {
    assert.equal(describeTunnel(base).status, 'offline');
  });

  test('a revoked enrolment shows as revoked and cannot be revoked again, even if still connected', () => {
    const d = describeTunnel({ ...base, revoked: true, connected: true });
    assert.equal(d.status, 'revoked');
    assert.equal(d.revocable, false);
  });

  test('an expired key is marked as expired in the key column', () => {
    const d = describeTunnel({ ...base, keyExpired: true });
    assert.match(d.keyExpires, /^expired /);
  });

  test('formatTime copes with missing and non-date values', () => {
    assert.equal(formatTime(null), '–');
    assert.equal(formatTime('not a date'), 'not a date');
  });
});

describe('tunnels on the dashboard', () => {
  let o;
  const TOKEN = 'admin-token';
  before(async () => {
    o = createOrchestrator({ port: 0, host: '127.0.0.1', token: TOKEN, sweepMs: 50, tunnel: { enrollToken: 'enrol', host: 'sshd.example', bind: '127.0.0.1', ports: '7100-7109', hostKeys: [] } });
    await o.start();
  });
  after(() => o.stop());

  test('the page has the tunnels table and the revoke notice', async () => {
    const html = await (await fetch(`${o.url}/ui/`)).text();
    assert.match(html, /id="tunnels"/);
    assert.match(html, /id="tunnels-notice"/);
  });

  test('the page script loads the model module and uses the admin tunnel endpoints', async () => {
    const js = await (await fetch(`${o.url}/ui/app.js`)).text();
    assert.match(js, /from '\.\/tunnel-model\.js'/);
    assert.match(js, /\/v1\/tunnels/);
    const model = await fetch(`${o.url}/ui/tunnel-model.js`);
    assert.equal(model.status, 200);
    assert.match(model.headers.get('content-type'), /javascript/);
  });

  test('the list endpoint the page reads needs the admin scope and returns an array', async () => {
    const ok = await fetch(`${o.url}/v1/tunnels`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).tunnels, []);
    assert.equal((await fetch(`${o.url}/v1/tunnels`)).status, 401);
  });
});
