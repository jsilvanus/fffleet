import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { createOrchestrator } from '../src/orchestrator.js';

const ENROLL = 'enrol-secret';
const WORKER = 'worker-secret';

function sshKey() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const len = b => { const h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
  return `ssh-ed25519 ${Buffer.concat([len(Buffer.from('ssh-ed25519')), len(raw)]).toString('base64')}`;
}

let o;
let base;
let admin;
let fake;
let tunnelPort;
let tunnelSecret;
let plainServer;
let fakePlainPort;

/** A stand-in worker: answers /metrics with its own text. */
function standIn() {
  return createServer((req, res) => {
    if (req.url === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      res.end('fffleet_fake_worker_metric 1\n');
    } else {
      res.writeHead(404).end();
    }
  });
}

before(async () => {
  plainServer = standIn();
  await new Promise(r => plainServer.listen(0, '127.0.0.1', r));
  fakePlainPort = plainServer.address().port;

  o = createOrchestrator({
    port: 0, host: '127.0.0.1', token: 'static-admin', workerToken: WORKER, sweepMs: 50,
    tunnel: { enrollToken: ENROLL, host: 'sshd.example', bind: '127.0.0.1', ports: '7110-7119', hostKeys: [] },
  });
  await o.start();
  base = o.url;
  admin = 'static-admin';

  const e = await fetch(`${base}/v1/workers/enroll`, {
    method: 'POST', headers: { authorization: `Bearer ${ENROLL}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'pi-m', publicKey: sshKey() }),
  }).then(r => r.json());
  tunnelSecret = e.workerSecret;
  tunnelPort = e.tunnel.remotePort;
  // In this test the tunnel port itself is where the stand-in worker answers.
  fake = standIn();
  await new Promise(r => fake.listen(tunnelPort, '127.0.0.1', r));
  // Register the tunnel worker (its URL is the tunnel port) and a plain worker at the other stand-in port.
  await fetch(`${base}/v1/workers/register`, {
    method: 'POST', headers: { authorization: `Bearer ${tunnelSecret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'pi-m', url: 'http://ignored.example:1', slots: { default: 1 }, kinds: ['batch'] }),
  });
  await fetch(`${base}/v1/workers/register`, {
    method: 'POST', headers: { authorization: `Bearer ${WORKER}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'plain', url: `http://127.0.0.1:${fakePlainPort}`, slots: { default: 1 }, kinds: ['batch'] }),
  });
});

after(async () => {
  await o.stop();
  await new Promise(r => fake.close(r));
  await new Promise(r => plainServer.close(r));
});

describe('worker metrics through the orchestrator', () => {
  test('a tunnel worker is scraped through the orchestrator, with its metrics path', async () => {
    const r = await fetch(`${base}/v1/workers/pi-m/metrics`, { headers: { authorization: `Bearer ${admin}` } });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'fffleet_fake_worker_metric 1\n');
    assert.match(r.headers.get('content-type'), /text\/plain/);
  });

  test('metrics for a non-tunnel worker are not proxied', async () => {
    const r = await fetch(`${base}/v1/workers/plain/metrics`, { headers: { authorization: `Bearer ${admin}` } });
    assert.equal(r.status, 404);
  });

  test('the metrics proxy needs the metrics scope', async () => {
    const r = await fetch(`${base}/v1/workers/pi-m/metrics`);
    assert.equal(r.status, 401);
  });

  test('service discovery points a tunnel worker at the orchestrator, and leaves other workers alone', async () => {
    const r = await fetch(`${base}/v1/sd/prometheus`, { headers: { authorization: `Bearer ${admin}` } });
    const list = await r.json();
    const tunnel = list.find(t => t.labels.fffleet_worker === 'pi-m');
    const plain = list.find(t => t.labels.fffleet_worker === 'plain');
    assert.deepEqual(tunnel.targets, [new URL(base).host]);
    assert.equal(tunnel.labels.__metrics_path__, '/v1/workers/pi-m/metrics');
    assert.equal(tunnel.labels.__scheme__, 'http');
    assert.deepEqual(plain.targets, [`127.0.0.1:${fakePlainPort}`]);
    assert.equal(plain.labels.__metrics_path__, '/metrics');
  });
});

