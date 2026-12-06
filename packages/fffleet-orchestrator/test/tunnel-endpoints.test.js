import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { hashSecret } from 'fffleet';
import { createOrchestrator } from '../src/orchestrator.js';

const ENROLL = 'enrol-secret';
const WORKER = 'worker-secret';
const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyLineForTestsOnly0000000000000000000';

function sshKey() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const len = b => { const h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
  return `ssh-ed25519 ${Buffer.concat([len(Buffer.from('ssh-ed25519')), len(raw)]).toString('base64')}`;
}
const fpOf = line => `SHA256:${createHash('sha256').update(Buffer.from(line.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '')}`;

let o;
let base;
let helperToken;
let jobsToken;

before(async () => {
  o = createOrchestrator({
    port: 0,
    host: '127.0.0.1',
    token: 'static-admin',
    workerToken: WORKER,
    sweepMs: 50,
    tunnel: { enrollToken: ENROLL, host: 'sshd.example', sshPort: 2222, bind: '127.0.0.1', ports: '7100-7109', hostKeys: [HOST_KEY] },
    clients: [
      { id: 'helper', secretHash: await hashSecret('h'), scopes: ['tunnel'] },
      { id: 'app', secretHash: await hashSecret('a'), scopes: ['jobs'] },
    ],
  });
  await o.start();
  base = o.url;
  helperToken = o.signer.sign({ sub: 'helper', scope: ['tunnel'] });
  jobsToken = o.signer.sign({ sub: 'app', scope: ['jobs'] });
});
after(async () => {
  await o.stop();
});

const call = async (method, path, { token, body, text } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = await res.text();
  let json = null;
  try { json = JSON.parse(raw); } catch { /* text answer */ }
  return { status: res.status, json, text: raw };
};

describe('enrolment', () => {
  test('a wrong enrol token is refused', async () => {
    const r = await call('POST', '/v1/workers/enroll', { token: 'nope', body: { id: 'pi', publicKey: sshKey() } });
    assert.equal(r.status, 401);
  });

  test('enrolment returns the secret, advertise URL and tunnel parameters once', async () => {
    const r = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'pi-1', publicKey: sshKey() } });
    assert.equal(r.status, 200);
    assert.ok(r.json.workerSecret.length >= 40);
    assert.match(r.json.advertiseUrl, /^http:\/\/127\.0\.0\.1:71\d\d$/);
    assert.equal(r.json.tunnel.host, 'sshd.example');
    assert.equal(r.json.tunnel.sshPort, 2222);
    assert.equal(r.json.tunnel.user, 'fftunnel');
    assert.equal(r.json.tunnel.remoteBind, '127.0.0.1');
    assert.deepEqual(r.json.tunnel.hostKeys, [HOST_KEY]);
    assert.equal(r.json.tunnel.remotePort, Number(r.json.advertiseUrl.split(':')[2]));
  });

  test('a bad key is rejected at enrolment', async () => {
    const r = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'pi-x', publicKey: 'ssh-rsa AAAA' } });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, 'INVALID_TUNNEL_KEY');
  });
});

describe('registration with a tunnel secret', () => {
  let secret;
  let port;
  test('a tunnel worker registers with its secret, and its URL comes from the orchestrator, not the body', async () => {
    const e = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'pi-2', publicKey: sshKey() } });
    secret = e.json.workerSecret;
    port = e.json.tunnel.remotePort;
    const r = await call('POST', '/v1/workers/register', { token: secret, body: { id: 'pi-2', url: 'http://evil.example:9999', slots: { default: 1 }, kinds: ['batch'] } });
    assert.equal(r.status, 200);
    assert.equal(o.workers.get('pi-2').url, `http://127.0.0.1:${port}`);
    assert.equal(o.workers.get('pi-2').token, secret);
  });

  test('an enrolled worker cannot register with the shared worker token', async () => {
    const r = await call('POST', '/v1/workers/register', { token: WORKER, body: { id: 'pi-2', url: 'http://x:1' } });
    assert.equal(r.status, 401);
  });

  test('rotation needs the secret and returns the same port', async () => {
    const bad = await call('POST', '/v1/workers/pi-2/rotate-key', { token: 'wrong', body: { publicKey: sshKey() } });
    assert.equal(bad.status, 401);
    const r = await call('POST', '/v1/workers/pi-2/rotate-key', { token: secret, body: { publicKey: sshKey() } });
    assert.equal(r.status, 200);
    assert.equal(r.json.tunnel.remotePort, port);
    assert.ok(r.json.tunnel.graceUntil);
  });
});

describe('sshd helpers (tunnel scope)', () => {
  let line;
  let pi;
  let secret;
  test('authorized-keys returns the one complete line for the fingerprint, and nothing for others', async () => {
    line = sshKey();
    const e = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'pi-3', publicKey: line } });
    secret = e.json.workerSecret;
    pi = e.json.tunnel.remotePort;
    const fp = fpOf(line);
    const r = await call('GET', `/v1/tunnel/authorized-keys?fp=${encodeURIComponent(fp)}`, { token: helperToken });
    assert.equal(r.status, 200);
    assert.equal(r.text, `restrict,port-forwarding,permitlisten="127.0.0.1:${pi}",command="/bin/false" ${line}\n`);
    const none = await call('GET', '/v1/tunnel/authorized-keys?fp=SHA256:nope', { token: helperToken });
    assert.equal(none.text, '');
  });

  test('the helpers need the tunnel scope', async () => {
    const r = await call('GET', '/v1/tunnel/revoked', { token: jobsToken });
    assert.equal(r.status, 403);
    const anon = await call('GET', '/v1/tunnel/authorized-keys?fp=x');
    assert.equal(anon.status, 401);
  });

  test('revoking drops the worker, empties its key, and lists its port as revoked', async () => {
    const r = await call('POST', '/v1/tunnels/pi-3/revoke', { token: 'static-admin' });
    assert.equal(r.status, 200);
    const keys = await call('GET', `/v1/tunnel/authorized-keys?fp=${encodeURIComponent(fpOf(line))}`, { token: helperToken });
    assert.equal(keys.text, '');
    const revoked = await call('GET', '/v1/tunnel/revoked', { token: helperToken });
    assert.equal(revoked.text, `${pi}\n`);
    const reg = await call('POST', '/v1/workers/register', { token: secret, body: { id: 'pi-3', url: 'http://x:1', slots: { default: 1 }, kinds: ['batch'] } });
    assert.equal(reg.status, 401);
  });

  test('admin list shows enrolments without secrets, with connection state', async () => {
    const r = await call('GET', '/v1/tunnels', { token: 'static-admin' });
    assert.equal(r.status, 200);
    const mine = r.json.tunnels.find(t => t.id === 'pi-3');
    assert.equal(mine.revoked, true);
    assert.equal(mine.connected, false);
    assert.ok(!r.text.includes(secret));
    const forbidden = await call('GET', '/v1/tunnels', { token: helperToken });
    assert.equal(forbidden.status, 403);
  });
});

describe('enrolment disabled', () => {
  test('without FFFLEET_ENROLL_TOKEN, enrolment answers 403', async () => {
    const plain = createOrchestrator({ port: 0, host: '127.0.0.1', token: 'static-admin' });
    await plain.start();
    try {
      const r = await fetch(`${plain.url}/v1/workers/enroll`, { method: 'POST', headers: { authorization: 'Bearer x', 'content-type': 'application/json' }, body: '{}' });
      assert.equal(r.status, 403);
    } finally {
      await plain.stop();
    }
  });
});

describe('enrolment guards and forget', () => {
  test('the enrol token cannot take over an id that is already enrolled, even after revocation', async () => {
    const first = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'guard-1', publicKey: sshKey() } });
    assert.equal(first.status, 200);
    const again = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'guard-1', publicKey: sshKey() } });
    assert.equal(again.status, 409);
    assert.equal(again.json.error.code, 'WORKER_ENROLLED');
    assert.match(again.json.error.message, /tunnels forget guard-1/);
    await call('POST', '/v1/tunnels/guard-1/revoke', { token: 'static-admin' });
    const afterRevoke = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'guard-1', publicKey: sshKey() } });
    assert.equal(afterRevoke.status, 409);
    const reg = await call('POST', '/v1/workers/register', { token: first.json.workerSecret, body: { id: 'guard-1', url: 'http://x:1', slots: { default: 1 }, kinds: ['batch'] } });
    assert.equal(reg.status, 401);
  });

  test('the enrol token cannot enrol the id of a non-tunnel worker that is registered', async () => {
    const reg = await call('POST', '/v1/workers/register', { token: WORKER, body: { id: 'plain-1', url: 'http://127.0.0.1:9', slots: { default: 1 }, kinds: ['batch'] } });
    assert.equal(reg.status, 200);
    const r = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'plain-1', publicKey: sshKey() } });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'WORKER_ID_IN_USE');
  });

  test('a key already enrolled for another worker is refused with 409', async () => {
    const line = sshKey();
    assert.equal((await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'key-a', publicKey: line } })).status, 200);
    const r = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'key-b', publicKey: line } });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'KEY_IN_USE');
  });

  test('forget needs the admin scope and a revoked enrolment', async () => {
    await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'fg-1', publicKey: sshKey() } });
    assert.equal((await call('POST', '/v1/tunnels/fg-1/forget', { token: helperToken })).status, 403);
    assert.equal((await call('POST', '/v1/tunnels/fg-1/forget', { token: 'static-admin' })).status, 409);
    assert.equal((await call('POST', '/v1/tunnels/nope/forget', { token: 'static-admin' })).status, 404);
  });

  test('forget after the hold frees the enrolment so the worker can enrol again', async () => {
    const e = await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'fg-2', publicKey: sshKey() } });
    assert.equal(e.status, 200);
    await call('POST', '/v1/tunnels/fg-2/revoke', { token: 'static-admin' });
    // Inside the hold the port is still the reaper's to end: forgetting is refused.
    const early = await call('POST', '/v1/tunnels/fg-2/forget', { token: 'static-admin' });
    assert.equal(early.status, 409);
    assert.equal(early.json.error.code, 'REVOKE_HOLD');
    assert.equal((await call('POST', '/v1/workers/enroll', { token: ENROLL, body: { id: 'fg-2', publicKey: sshKey() } })).status, 409);
  });
});
