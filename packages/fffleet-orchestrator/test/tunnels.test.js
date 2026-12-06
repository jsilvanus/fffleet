import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ROTATION_GRACE_MS, authorizedKeysText, fingerprintOf, openTunnelRegistry, parsePortRange, validatePublicKey,
} from '../src/tunnels.js';

const hasSqlite = await import('node:sqlite').then(() => true, () => false);

/** A fresh ssh-ed25519 public key line, built the way ssh-keygen does (string "ssh-ed25519", string key). */
function sshKey() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const len = b => { const h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
  const blob = Buffer.concat([len(Buffer.from('ssh-ed25519')), len(raw)]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}

/** A controllable clock. */
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: ms => { t += ms; } };
}

const dirs = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop(), { recursive: true, force: true });
});

describe('validatePublicKey', () => {
  test('accepts an ssh-ed25519 key and returns its SHA256 fingerprint', () => {
    const line = sshKey();
    const k = validatePublicKey(line);
    assert.equal(k.line, line);
    assert.match(k.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
    assert.equal(k.fingerprint, fingerprintOf(Buffer.from(line.split(' ')[1], 'base64')));
  });

  test('rejects other key types, options, comments, newlines and oversized input', () => {
    const line = sshKey();
    const body = line.split(' ')[1];
    const bad = [
      `ssh-rsa ${body}`,
      `restrict ${line}`,
      `${line} someone@example`,
      `${line}\nssh-ed25519 AAAA`,
      `${line}\0`,
      `ssh-ed25519 ${'A'.repeat(300)}`,
      'ssh-ed25519 not-base64!!',
      `ssh-ed25519 ${Buffer.from('short').toString('base64')}`,
      '',
      null,
      42,
    ];
    for (const b of bad) assert.throws(() => validatePublicKey(b), { code: 'INVALID_TUNNEL_KEY' }, String(b));
  });
});

describe('parsePortRange', () => {
  test('reads a range or a single port and refuses bad ones', () => {
    assert.deepEqual(parsePortRange('7100-7199'), { low: 7100, high: 7199 });
    assert.deepEqual(parsePortRange('7100'), { low: 7100, high: 7100 });
    assert.throws(() => parsePortRange('80-90'));
    assert.throws(() => parsePortRange('7200-7100'));
    assert.throws(() => parsePortRange('abc'));
  });
});

describe('tunnel registry (memory)', () => {
  test('enrol returns a secret once and allocates stable, distinct ports', async () => {
    const reg = await openTunnelRegistry({ ports: '7100-7102' });
    const a = reg.enroll({ id: 'pi-1', publicKey: sshKey() });
    const b = reg.enroll({ id: 'pi-2', publicKey: sshKey() });
    assert.equal(a.port, 7100);
    assert.equal(b.port, 7101);
    assert.ok(a.workerSecret.length >= 40);
    assert.notEqual(a.workerSecret, b.workerSecret);
    assert.equal(reg.authenticate('pi-1', a.workerSecret), true);
    assert.equal(reg.authenticate('pi-1', b.workerSecret), false);
    assert.equal(reg.authenticate('pi-3', a.workerSecret), false);
  });

  test('re-enrolling keeps the port and invalidates the old secret', async () => {
    const reg = await openTunnelRegistry({ ports: '7100-7102' });
    const first = reg.enroll({ id: 'pi-1', publicKey: sshKey() });
    reg.enroll({ id: 'pi-2', publicKey: sshKey() });
    const again = reg.enroll({ id: 'pi-1', publicKey: sshKey() });
    assert.equal(again.port, first.port);
    assert.equal(reg.authenticate('pi-1', first.workerSecret), false);
    assert.equal(reg.authenticate('pi-1', again.workerSecret), true);
  });

  test('exhausting the range is an error, not a reused port', async () => {
    const reg = await openTunnelRegistry({ ports: '7100-7100' });
    reg.enroll({ id: 'a', publicKey: sshKey() });
    assert.throws(() => reg.enroll({ id: 'b', publicKey: sshKey() }), { code: 'TUNNEL_PORTS_EXHAUSTED' });
  });

  test('rejects bad worker ids and keys at enrolment', async () => {
    const reg = await openTunnelRegistry();
    assert.throws(() => reg.enroll({ id: '../etc', publicKey: sshKey() }), { code: 'INVALID_WORKER' });
    assert.throws(() => reg.enroll({ id: 'pi', publicKey: 'ssh-rsa AAAA' }), { code: 'INVALID_TUNNEL_KEY' });
  });

  test('a key is returned by fingerprint only while it is valid', async () => {
    const c = clock();
    const reg = await openTunnelRegistry({ ports: '7100-7199', keyTtlMs: 1000, now: c.now });
    const line = sshKey();
    const { port } = reg.enroll({ id: 'pi', publicKey: line });
    const fp = validatePublicKey(line).fingerprint;
    assert.deepEqual(reg.validKeysFor(fp), [{ id: 'pi', port, publicKey: line }]);
    assert.deepEqual(reg.validKeysFor('SHA256:unknown'), []);
    c.advance(1000);
    assert.deepEqual(reg.validKeysFor(fp), []);
  });

  test('rotation keeps the port, returns the new key, and keeps the old one for the grace period only', async () => {
    const c = clock();
    const reg = await openTunnelRegistry({ ports: '7100-7199', keyTtlMs: 10 * ROTATION_GRACE_MS, now: c.now });
    const old = sshKey();
    const { workerSecret, port } = reg.enroll({ id: 'pi', publicKey: old });
    const oldFp = validatePublicKey(old).fingerprint;
    const fresh = sshKey();
    const freshFp = validatePublicKey(fresh).fingerprint;
    const r = reg.rotate('pi', workerSecret, fresh);
    assert.equal(r.port, port);
    assert.deepEqual(reg.validKeysFor(freshFp).map(e => e.publicKey), [fresh]);
    assert.deepEqual(reg.validKeysFor(oldFp).map(e => e.publicKey), [old]);
    c.advance(ROTATION_GRACE_MS + 1);
    assert.deepEqual(reg.validKeysFor(oldFp), []);
    assert.equal(reg.validKeysFor(freshFp).length, 1);
  });

  test('rotation works after the key expired, with the secret, and not without it', async () => {
    const c = clock();
    const reg = await openTunnelRegistry({ keyTtlMs: 10, now: c.now });
    const { workerSecret } = reg.enroll({ id: 'pi', publicKey: sshKey() });
    c.advance(1000);
    assert.throws(() => reg.rotate('pi', 'wrong', sshKey()), { code: 'UNAUTHORIZED' });
    assert.ok(reg.rotate('pi', workerSecret, sshKey()).keyExpiresAt > c.now());
  });

  test('revoke: no keys, no authentication, listed as revoked, port kept reserved', async () => {
    const reg = await openTunnelRegistry({ ports: '7100-7101' });
    const line = sshKey();
    const fp = validatePublicKey(line).fingerprint;
    const a = reg.enroll({ id: 'a', publicKey: line });
    reg.enroll({ id: 'b', publicKey: sshKey() });
    assert.equal(reg.revoke('a').port, a.port);
    assert.equal(reg.revoke('missing'), null);
    assert.deepEqual(reg.validKeysFor(fp), []);
    assert.equal(reg.authenticate('a', a.workerSecret), false);
    assert.deepEqual(reg.revoked().map(r => r.id), ['a']);
    // The revoked port is still reserved: a new worker cannot take it, the range is full.
    assert.throws(() => reg.enroll({ id: 'c', publicKey: sshKey() }), { code: 'TUNNEL_PORTS_EXHAUSTED' });
    // Enrolling the same id again clears the revocation and keeps the port.
    const again = reg.enroll({ id: 'a', publicKey: sshKey() });
    assert.equal(again.port, a.port);
    assert.deepEqual(reg.revoked(), []);
  });

  test('list shows no secrets or keys', async () => {
    const reg = await openTunnelRegistry();
    const { workerSecret } = reg.enroll({ id: 'pi', publicKey: sshKey() });
    const text = JSON.stringify(reg.list());
    assert.ok(!text.includes(workerSecret));
    assert.ok(!text.includes('ssh-ed25519 '));
    assert.equal(reg.list()[0].id, 'pi');
  });

  test('authorizedKeysText lets a key listen on its own port only and nothing else', async () => {
    const line = sshKey();
    const text = authorizedKeysText([{ id: 'pi', port: 7105, publicKey: line }], '127.0.0.1');
    assert.equal(text, `restrict,port-forwarding,permitlisten="127.0.0.1:7105",command="/bin/false" ${line}\n`);
    assert.equal(authorizedKeysText([]), '');
  });
});

describe('tunnel registry (sqlite state file)', { skip: !hasSqlite && 'node:sqlite is not available' }, () => {
  test('enrolments and grace keys survive a reopen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fffleet-tunnels-'));
    dirs.push(dir);
    const file = join(dir, 'state.db');
    const c = clock();
    const first = await openTunnelRegistry({ stateFile: file, ports: '7100-7199', now: c.now });
    const { workerSecret, port } = first.enroll({ id: 'pi', publicKey: sshKey() });
    const old = sshKey();
    first.enroll({ id: 'other', publicKey: old });
    first.revoke('other');
    first.close();

    const second = await openTunnelRegistry({ stateFile: file, ports: '7100-7199', now: c.now });
    assert.equal(second.authenticate('pi', workerSecret), true);
    assert.equal(second.enroll({ id: 'pi', publicKey: sshKey() }).port, port);
    assert.deepEqual(second.revoked().map(r => r.id), ['other']);
    second.close();
  });
});
