import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTunnelClient, isPrivateHost, parseTunnelParams, plaintextWarning, sshArgs } from '../src/tunnel.js';
import { createWorker } from '../src/worker.js';

const ENROLL = 'enrol-token-for-tests-0123456789';
const u32 = n => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

/** A valid ssh-ed25519 public key line, built the way OpenSSH stores it (no comment). */
function ed25519Line() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const name = Buffer.from('ssh-ed25519');
  return `ssh-ed25519 ${Buffer.concat([u32(name.length), name, u32(32), raw]).toString('base64')}`;
}

/** Stands in for ssh-keygen: writes a private and a public file, returns the public line. */
const fakeKeygen = keyPath => {
  const line = ed25519Line();
  writeFileSync(keyPath, `PRIVATE ${line}\n`, { mode: 0o600 });
  writeFileSync(`${keyPath}.pub`, `${line} comment-that-is-dropped\n`);
  return line;
};

/** A fake ssh: records its argv (one JSON line per run) and then either exits at once or stays up until SIGTERM. */
function fakeSsh(dir, mode = 'run') {
  const bin = path.join(dir, 'fake-ssh');
  const log = path.join(dir, 'ssh-runs.jsonl');
  writeFileSync(bin, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), at: Date.now() }) + '\\n');
if (${JSON.stringify(mode)} === 'exit') process.exit(255);
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`);
  chmodSync(bin, 0o755);
  return { bin, runs: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) };
}

/** A fake orchestrator with the enrol, rotate and register endpoints the tunnel client talks to. */
async function fakeOrchestrator({ ttlMs = 60_000 } = {}) {
  const hostKey = ed25519Line();
  const state = { enrolled: null, rotations: 0, registers: [], enrollAuth: [], tunnelPort: 7101 };
  const tunnelFor = () => ({
    host: 'sshd.test',
    sshPort: 2222,
    user: 'fftunnel',
    remoteBind: '127.0.0.1',
    remotePort: state.tunnelPort,
    hostKeys: [hostKey],
    keyExpiresAt: new Date(Date.now() + ttlMs).toISOString(),
  });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (req.url === '/v1/workers/enroll') {
      state.enrollAuth.push(bearer);
      if (bearer !== ENROLL) return send(401, { error: { code: 'UNAUTHORIZED' } });
      state.enrolled = { id: body.id, publicKey: body.publicKey, secret: `secret-${body.id}-0123456789abcdef` };
      return send(200, { id: body.id, workerSecret: state.enrolled.secret, advertiseUrl: `http://127.0.0.1:${state.tunnelPort}`, tunnel: tunnelFor() });
    }
    const rotate = req.url.match(/^\/v1\/workers\/([^/]+)\/rotate-key$/);
    if (rotate) {
      if (!state.enrolled || bearer !== state.enrolled.secret) return send(401, { error: { code: 'UNAUTHORIZED' } });
      state.rotations += 1;
      state.enrolled.publicKey = body.publicKey;
      return send(200, { id: state.enrolled.id, advertiseUrl: `http://127.0.0.1:${state.tunnelPort}`, tunnel: { ...tunnelFor(), graceUntil: null } });
    }
    if (req.url === '/v1/workers/register') {
      state.registers.push(bearer);
      return send(200, { id: body.id });
    }
    send(404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, state, close: () => new Promise(resolve => server.close(resolve)) };
}

const waitFor = async (check, ms = 4000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return false;
};

// The fake ssh is a POSIX shebang script, and file modes are POSIX-only: those tests run on Linux and macOS.
const posix = process.platform !== 'win32';
const skipOnWindows = posix ? false : 'needs a POSIX fake ssh and file modes';

describe('worker tunnel client', () => {
  let dir;
  let orch;
  let logs;
  let clients;
  const log = msg => logs.push(msg);

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'fffleet-tunnel-'));
    logs = [];
    clients = [];
    orch = await fakeOrchestrator();
  });
  afterEach(async () => {
    await Promise.all(clients.map(c => c.stop()));
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Every client made here is stopped in afterEach, so a failing test cannot leave an ssh child running.
  const client = (extra = {}) => {
    const c = createTunnelClient({
      id: 'pi-1',
      orchestratorUrl: orch.url,
      enrollToken: ENROLL,
      stateDir: path.join(dir, 'state'),
      localPort: () => 5100,
      generateKey: fakeKeygen,
      backoff: { baseMs: 20, maxMs: 80, stableMs: 10_000 },
      log,
      ...extra,
    });
    clients.push(c);
    return c;
  };

  test('enrols once, saves the secret and pins the host keys', { skip: skipOnWindows }, async () => {
    const t = client({ sshBin: fakeSsh(dir).bin });
    await t.ensureEnrolled();
    assert.equal(orch.state.enrolled.id, 'pi-1');
    assert.equal(t.secret, orch.state.enrolled.secret);
    assert.deepEqual(orch.state.enrollAuth, [ENROLL]);
    // The public key sent has no options and no comment: exactly one ssh-ed25519 line.
    assert.match(orch.state.enrolled.publicKey, /^ssh-ed25519 [A-Za-z0-9+/=]+$/);
    const stateFile = path.join(dir, 'state', 'tunnel.json');
    if (posix) {
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);
      assert.equal(statSync(path.join(dir, 'state', 'id_ed25519')).mode & 0o777, 0o600);
    }
    const knownHosts = readFileSync(path.join(dir, 'state', 'known_hosts'), 'utf8');
    assert.match(knownHosts, /^\[sshd\.test\]:2222 ssh-ed25519 /);
  });

  test('a second start reuses the saved enrolment without enrolling again', async () => {
    await client({ sshBin: fakeSsh(dir).bin }).ensureEnrolled();
    const again = client({ enrollToken: null, sshBin: fakeSsh(dir).bin });
    await again.ensureEnrolled();
    assert.equal(again.secret, orch.state.enrolled.secret);
    assert.equal(orch.state.enrollAuth.length, 1);
  });

  test('a saved state belonging to another worker id is refused', async () => {
    await client().ensureEnrolled();
    const other = client({ id: 'pi-2' });
    await assert.rejects(other.ensureEnrolled(), /belongs to another worker/);
  });

  test('starts ssh with an argv array that forwards the remote port to the worker', { skip: skipOnWindows }, async () => {
    const ssh = fakeSsh(dir);
    const t = client({ sshBin: ssh.bin });
    await t.ensureEnrolled();
    await t.start();
    assert.ok(await waitFor(() => ssh.runs().length === 1));
    await t.stop();
    const argv = ssh.runs()[0].argv;
    const at = flag => argv[argv.indexOf(flag) + 1];
    assert.equal(at('-R'), '127.0.0.1:7101:127.0.0.1:5100');
    assert.equal(at('-p'), '2222');
    assert.equal(at('-i'), path.join(dir, 'state', 'id_ed25519'));
    assert.equal(argv.at(-1), 'fftunnel@sshd.test');
    assert.ok(argv.includes('ExitOnForwardFailure=yes'));
    assert.ok(argv.includes('StrictHostKeyChecking=yes'));
    assert.ok(argv.includes('BatchMode=yes'));
    assert.ok(argv.includes(`UserKnownHostsFile=${path.join(dir, 'state', 'known_hosts')}`));
  });

  test('restarts a dead ssh with growing backoff', { skip: skipOnWindows }, async () => {
    const ssh = fakeSsh(dir, 'exit');
    const t = client({ sshBin: ssh.bin });
    await t.ensureEnrolled();
    await t.start();
    assert.ok(await waitFor(() => ssh.runs().length >= 3));
    await t.stop();
    assert.ok(logs.some(l => l.includes('retrying the tunnel in 20 ms')));
    assert.ok(logs.some(l => l.includes('retrying the tunnel in 40 ms')));
  });

  test('rotates the key at half its TTL and restarts ssh on the new key', { skip: skipOnWindows }, async () => {
    orch = await (async () => {
      await orch.close();
      return fakeOrchestrator({ ttlMs: 600 });
    })();
    const ssh = fakeSsh(dir);
    const t = client({ sshBin: ssh.bin });
    await t.ensureEnrolled();
    const pubPath = path.join(dir, 'state', 'id_ed25519.pub');
    const firstPub = readFileSync(pubPath, 'utf8');
    await t.start();
    assert.ok(await waitFor(() => orch.state.rotations >= 1));
    assert.ok(await waitFor(() => ssh.runs().length >= 2));
    await t.stop();
    // The orchestrator holds the new key, the disk holds the same new key, and the old one is gone.
    const diskPub = readFileSync(pubPath, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
    assert.equal(diskPub, orch.state.enrolled.publicKey);
    assert.notEqual(firstPub, readFileSync(pubPath, 'utf8'));
    assert.equal(existsSync(path.join(dir, 'state', 'id_ed25519.next')), false);
  });

  test('rotates with the secret when the key file is lost, without the enrol token', { skip: skipOnWindows }, async () => {
    await client().ensureEnrolled();
    const lost = path.join(dir, 'state', 'id_ed25519');
    rmSync(lost, { force: true });
    rmSync(`${lost}.pub`, { force: true });
    const t = client({ enrollToken: null });
    await t.ensureEnrolled();
    assert.equal(orch.state.rotations, 1);
    assert.equal(existsSync(lost), true);
  });

  test('refuses server replies that could inject options or a bad port', async () => {
    const good = {
      host: 'sshd.test', sshPort: 22, user: 'fftunnel', remoteBind: '127.0.0.1', remotePort: 7101,
      hostKeys: [ed25519Line()], keyExpiresAt: new Date(Date.now() + 1000).toISOString(),
    };
    assert.equal(parseTunnelParams(good).remotePort, 7101);
    for (const bad of [
      { ...good, host: '-oProxyCommand=evil' },
      { ...good, user: 'a b' },
      { ...good, remotePort: 70000 },
      { ...good, remoteBind: '-x' },
      { ...good, hostKeys: ['ssh-ed25519 AAAA\nssh-rsa x'] },
      { ...good, keyExpiresAt: 'soon' },
    ]) {
      assert.throws(() => parseTunnelParams(bad), /tunnel: /);
    }
  });

  test('sshArgs brackets an IPv6 bind address', () => {
    const args = sshArgs({ keyPath: 'k', knownHostsPath: 'h', host: 'x', sshPort: 22, user: 'u', remoteBind: '::1', remotePort: 7100, localPort: 5100 });
    assert.equal(args[args.indexOf('-R') + 1], '[::1]:7100:127.0.0.1:5100');
  });

  test('a key lifetime longer than a timer holds does not rotate at once', { skip: skipOnWindows }, async () => {
    // Half of 60 days is past 2^31 - 1 ms: an unclamped timer would fire immediately and rotate in a loop.
    orch = await (async () => {
      await orch.close();
      return fakeOrchestrator({ ttlMs: 60 * 24 * 3600 * 1000 });
    })();
    const t = client({ sshBin: fakeSsh(dir).bin });
    await t.ensureEnrolled();
    await t.start();
    await new Promise(r => setTimeout(r, 300));
    assert.equal(orch.state.rotations, 0);
    await t.stop();
  });

  test('stop ends the ssh child', { skip: skipOnWindows }, async () => {
    const ssh = fakeSsh(dir);
    const t = client({ sshBin: ssh.bin });
    await t.ensureEnrolled();
    await t.start();
    assert.ok(await waitFor(() => ssh.runs().length === 1));
    await t.stop();
    const before = ssh.runs().length;
    await new Promise(r => setTimeout(r, 200));
    assert.equal(ssh.runs().length, before);
  });

  test('a worker registers with its tunnel secret, and accepts only that secret', { skip: skipOnWindows }, async () => {
    const ssh = fakeSsh(dir);
    const w = createWorker({
      id: 'pi-1',
      port: 0,
      host: '127.0.0.1',
      orchestratorUrl: orch.url,
      heartbeatMs: 60_000,
      slots: { default: 1 },
      tunnel: { enrollToken: ENROLL, stateDir: path.join(dir, 'state'), sshBin: ssh.bin, generateKey: fakeKeygen, backoff: { baseMs: 20, maxMs: 80, stableMs: 10_000 } },
      log,
    });
    await w.start();
    try {
      assert.ok(orch.state.registers.length >= 1);
      assert.equal(orch.state.registers[0], orch.state.enrolled.secret);
      const open = await fetch(`${w.url}/v1/capabilities`).catch(() => null);
      assert.ok(open, 'the worker listens');
      assert.equal(open.status, 401);
      const withSecret = await fetch(`${w.url}/v1/capabilities`, { headers: { authorization: `Bearer ${orch.state.enrolled.secret}` } });
      assert.notEqual(withSecret.status, 401);
    } finally {
      await w.stop();
    }
  });
});

describe('plaintext http warning', () => {
  test('loopback and private addresses are fine', () => {
    for (const url of ['http://127.0.0.1:5000', 'http://localhost:5000', 'http://10.0.0.2:7000', 'http://192.168.1.5', 'http://172.20.0.3:5000', 'http://[::1]:5000', 'http://[fd00::5]:5000', 'https://fleet.example']) {
      assert.equal(plaintextWarning(url), null, url);
    }
  });

  test('plain http to a public or unknown host gets a warning, and host names are not looked up', () => {
    assert.match(plaintextWarning('http://8.8.8.8:5000'), /plain http.*enrolment token.*https/);
    assert.match(plaintextWarning('http://fleet.example'), /plain http/);
    assert.match(plaintextWarning('http://172.32.0.1'), /plain http/);
    assert.equal(plaintextWarning('not a url'), null);
  });

  test('isPrivateHost reads IPv6 by its form, not by its first letters', () => {
    assert.equal(isPrivateHost('fcserver.example'), false);
    assert.equal(isPrivateHost('fe80::1'), true);
    assert.equal(isPrivateHost('2001:db8::1'), false);
  });
});
