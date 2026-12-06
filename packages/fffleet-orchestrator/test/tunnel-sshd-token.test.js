import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hashSecret } from 'fffleet';
import { createOrchestrator } from '../src/orchestrator.js';

const SSHD = 'sshd-helper-token-0123456789abcdef';
const ENROLL = 'enrol-secret-0123456789abcdef';
const WORKER = 'worker-secret-0123456789abcdef';
const ADMIN = 'static-admin-0123456789abcdef';

const fp = 'SHA256:' + createHash('sha256').update('nobody').digest('base64').replace(/=+$/, '');

async function get(base, path, token) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = await fetch(base + path, { headers });
  return { status: res.status, text: await res.text() };
}

describe('sshd helper token (tunnel.sshdToken)', () => {
  let o;
  let base;
  let jobsToken;
  before(async () => {
    o = createOrchestrator({
      port: 0,
      host: '127.0.0.1',
      token: ADMIN,
      workerToken: WORKER,
      tunnel: { enrollToken: ENROLL, sshdToken: SSHD, host: 'sshd.example', ports: '7100-7109' },
      clients: [{ id: 'app', secretHash: await hashSecret('a'), scopes: ['jobs'] }],
    });
    await o.start();
    base = o.url;
    jobsToken = o.signer.sign({ sub: 'app', scope: ['jobs'] });
  });
  after(async () => {
    await o.stop();
  });

  test('the static token reads both helper endpoints', async () => {
    assert.equal((await get(base, `/v1/tunnel/authorized-keys?fp=${encodeURIComponent(fp)}`, SSHD)).status, 200);
    assert.equal((await get(base, '/v1/tunnel/revoked', SSHD)).status, 200);
  });

  test('the static token is a tunnel scope only: 403 on the admin and job endpoints', async () => {
    assert.equal((await get(base, '/v1/tunnels', SSHD)).status, 403);
    assert.equal((await get(base, '/v1/jobs', SSHD)).status, 403);
    assert.equal((await get(base, '/v1/workers', SSHD)).status, 403);
  });

  test('the helpers refuse a wrong or missing credential, and a job token', async () => {
    assert.equal((await get(base, '/v1/tunnel/revoked', 'nope')).status, 401);
    assert.equal((await get(base, '/v1/tunnel/revoked')).status, 401);
    assert.equal((await get(base, '/v1/tunnel/revoked', jobsToken)).status, 403);
  });

  test('the admin token still reads the helpers, as before', async () => {
    assert.equal((await get(base, '/v1/tunnel/revoked', ADMIN)).status, 200);
  });
});

describe('sshd helper token refused when it equals another secret', () => {
  test('it must differ from the admin, worker and enrol tokens', () => {
    for (const clash of [
      { token: SSHD, tunnel: { sshdToken: SSHD } },
      { workerToken: SSHD, tunnel: { sshdToken: SSHD } },
      { token: ADMIN, tunnel: { sshdToken: ADMIN } },
      { tunnel: { sshdToken: ENROLL, enrollToken: ENROLL } },
    ]) {
      assert.throws(() => createOrchestrator({ port: 0, host: '127.0.0.1', ...clash }), /must differ/);
    }
    assert.doesNotThrow(() => createOrchestrator({ port: 0, host: '127.0.0.1', token: ADMIN, tunnel: { sshdToken: SSHD } }));
  });
});

describe('open mode and the sshd helper token', () => {
  test('without FFFLEET_TUNNEL_TOKEN the helpers answer 403, not open data', async () => {
    const o = createOrchestrator({ port: 0, host: '127.0.0.1' });
    await o.start();
    try {
      const r = await get(o.url, '/v1/tunnel/revoked');
      assert.equal(r.status, 403);
      assert.equal((await get(o.url, `/v1/tunnel/authorized-keys?fp=${encodeURIComponent(fp)}`)).status, 403);
    } finally {
      await o.stop();
    }
  });

  test('with FFFLEET_TUNNEL_TOKEN the helpers need that token, and the rest of the open API stays open', async () => {
    const o = createOrchestrator({ port: 0, host: '127.0.0.1', tunnel: { sshdToken: SSHD } });
    await o.start();
    try {
      assert.equal((await get(o.url, '/v1/tunnel/revoked')).status, 401);
      assert.equal((await get(o.url, '/v1/tunnel/revoked', 'wrong')).status, 401);
      assert.equal((await get(o.url, '/v1/tunnel/revoked', SSHD)).status, 200);
      assert.equal((await get(o.url, '/v1/capabilities')).status, 200);
    } finally {
      await o.stop();
    }
  });
});
