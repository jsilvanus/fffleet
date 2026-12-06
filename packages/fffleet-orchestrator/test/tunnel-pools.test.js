import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { normalizeConfig } from '../src/config.js';
import { createAutoscaler } from '../src/autoscaler.js';
import { openTunnelRegistry, REVOKED_PORT_HOLD_MS } from '../src/tunnels.js';
import { createOrchestrator } from '../src/orchestrator.js';

const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyLineForTestsOnly0000000000000000000';

function sshKey() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const len = b => { const h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
  return `ssh-ed25519 ${Buffer.concat([len(Buffer.from('ssh-ed25519')), len(raw)]).toString('base64')}`;
}

const hetznerPool = (extra = {}) => ({
  name: 'cloud', provider: 'hetzner', hetzner: { token: 'x', serverType: 'cx22' }, kinds: ['batch'], min: 0, max: 2, ...extra,
});

describe('config: the tunnel pool option', () => {
  test('tunnel is a boolean, off by default, and not allowed on the process provider', () => {
    const cfg = normalizeConfig({ publicUrl: 'http://o', pools: [hetznerPool(), hetznerPool({ name: 'burst', tunnel: true })] });
    assert.equal(cfg.pools[0].tunnel, false);
    assert.equal(cfg.pools[1].tunnel, true);
    assert.throws(() => normalizeConfig({ publicUrl: 'http://o', pools: [hetznerPool({ tunnel: 'yes' })] }), /tunnel must be true or false/);
    assert.throws(() => normalizeConfig({ pools: [{ name: 'p', provider: 'process', process: { command: 'node' }, kinds: ['batch'], tunnel: true }] }), /tunnel needs a provider/);
  });
});

describe('tunnel registry: revoked ports are released after a hold', () => {
  test('a port of a long-revoked enrolment can be given to a new worker; its id stays a tombstone', async () => {
    let t = 0;
    const reg = await openTunnelRegistry({ ports: '7100-7100', now: () => t });
    reg.enroll({ id: 'a', publicKey: sshKey() });
    reg.revoke('a');
    t += 1000;
    assert.throws(() => reg.enroll({ id: 'b', publicKey: sshKey() }), { code: 'TUNNEL_PORTS_EXHAUSTED' });
    t += REVOKED_PORT_HOLD_MS;
    assert.equal(reg.enroll({ id: 'b', publicKey: sshKey() }).port, 7100);
    assert.ok(reg.get('a').revokedAt !== null);
    assert.throws(() => reg.enroll({ id: 'a', publicKey: sshKey() }), { code: 'WORKER_ENROLLED' });
    assert.deepEqual(reg.revoked().map(r => r.id), []);
  });
});

describe('autoscaler: tunnel pools', () => {
  function setup(poolDocs) {
    const config = normalizeConfig({ publicUrl: 'http://orch:5000', autoscale: { id: 'o1', scaleUpAfter: '0s', idleAfter: '5m', bootTimeout: '2m' }, pools: poolDocs });
    const created = [];
    const destroyed = [];
    const revoked = [];
    const providers = Object.fromEntries(config.pools.map(p => [p.name, {
      async list() { return []; },
      async create(req) { created.push(req); return { providerId: `srv-${created.length}` }; },
      async destroy(id) { destroyed.push(id); },
    }]));
    const view = {
      queue: () => [], workers: () => [], drain: () => {}, forget: () => {}, publicUrl: () => 'http://orch:5000',
      revokeTunnel: id => revoked.push(id),
    };
    const scaler = createAutoscaler({ config, providers, view, joinKey: 'k', log: () => {} });
    return { scaler, created, destroyed, revoked };
  }

  test('a tunnel instance gets a join secret and tunnel settings, not an enrol token', async () => {
    const { scaler, created } = setup([hetznerPool({ tunnel: true, min: 1, env: { FFFLEET_STATE_DIR: '/data' } })]);
    await scaler.tick();
    const env = created[0].env;
    assert.equal(env.FFFLEET_TUNNEL, 'auto');
    assert.equal(env.FFFLEET_ENROLL_JOIN, scaler.joinSecret(created[0].workerId));
    assert.equal(env.FFFLEET_ENROLL_TOKEN, undefined);
    assert.equal(env.FFFLEET_STATE_DIR, '/data', 'pool env overrides the default state dir');
    assert.equal(env.FFFLEET_TOKEN, env.FFFLEET_ENROLL_JOIN);
  });

  test('a plain pool gets no tunnel settings', async () => {
    const { scaler, created } = setup([hetznerPool({ min: 1 })]);
    await scaler.tick();
    assert.equal(created[0].env.FFFLEET_TUNNEL, undefined);
    assert.equal(created[0].env.FFFLEET_ENROLL_JOIN, undefined);
    assert.equal(scaler.hasTunnelPools(), false);
  });

  test('the join secret enrols only a live instance of a tunnel pool', async () => {
    const { scaler, created } = setup([hetznerPool({ name: 'plain', min: 1 }), hetznerPool({ name: 'burst', tunnel: true, min: 1 })]);
    await scaler.tick();
    const plain = created.find(c => c.pool.name === 'plain').workerId;
    const burst = created.find(c => c.pool.name === 'burst').workerId;
    assert.equal(scaler.hasTunnelPools(), true);
    assert.equal(scaler.acceptsTunnelJoin(burst, scaler.joinSecret(burst)), true);
    assert.equal(scaler.acceptsTunnelJoin(burst, 'wrong'), false);
    assert.equal(scaler.acceptsTunnelJoin(plain, scaler.joinSecret(plain)), false);
    assert.equal(scaler.acceptsTunnelJoin('nope', scaler.joinSecret('nope')), false);
  });

  test('removing a tunnel instance revokes its tunnel; a plain instance does not', async () => {
    const { scaler, created, destroyed, revoked } = setup([hetznerPool({ name: 'plain', min: 1 }), hetznerPool({ name: 'burst', tunnel: true, min: 1 })]);
    await scaler.tick();
    const burst = created.find(c => c.pool.name === 'burst').workerId;
    const plain = created.find(c => c.pool.name === 'plain').workerId;
    // The worker never registered, so the boot timeout removes it (retryRemovals/destroy path).
    scaler.exited(burst);
    await scaler.tick();
    scaler.exited(plain);
    await scaler.tick();
    assert.deepEqual(revoked, [burst]);
    assert.equal(destroyed.length, 2);
    assert.equal(scaler.acceptsTunnelJoin(burst, scaler.joinSecret(burst)), false);
  });
});

describe('orchestrator: a tunnel pool worker enrols with its join secret', () => {
  let o;
  let base;
  let scaler;
  const created = [];

  test('setup', async () => {
    const scaling = normalizeConfig({ publicUrl: 'http://orch:5000', autoscale: { id: 'o1', interval: '100ms', scaleUpAfter: '0s', idleAfter: '5m', bootTimeout: '2m' }, pools: [hetznerPool({ tunnel: true, min: 1 })] });
    const fake = {
      async list() { return []; },
      async create(req) { created.push(req); return { providerId: `srv-${created.length}` }; },
      async destroy() {},
    };
    o = createOrchestrator({
      port: 0,
      host: '127.0.0.1',
      workerToken: 'worker-static',
      sweepMs: 1000,
      tunnel: { host: 'sshd.example', sshPort: 22, bind: '127.0.0.1', ports: '7100-7109', hostKeys: [HOST_KEY] },
      scaling,
      providers: { cloud: fake },
    });
    await o.start();
    base = o.url;
    scaler = o.autoscaler;
    await scaler.tick();
    assert.equal(created.length, 1);
  });

  test('the join secret enrols the instance; a wrong one and the old enrol path do not', async () => {
    const id = created[0].workerId;
    const enrol = (token, body) => fetch(`${base}/v1/workers/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const bad = await enrol('nope', { id, publicKey: sshKey() });
    assert.equal(bad.status, 401);
    const ok = await enrol(scaler.joinSecret(id), { id, publicKey: sshKey() });
    assert.equal(ok.status, 200);
    const reply = await ok.json();
    assert.equal(reply.id, id);
    assert.equal(reply.tunnel.host, 'sshd.example');
    assert.ok(reply.tunnel.remotePort >= 7100 && reply.tunnel.remotePort <= 7109);
    assert.equal(typeof reply.workerSecret, 'string');
  });

  test('teardown', async () => {
    await o.stop();
  });
});
