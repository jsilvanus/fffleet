import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('deploy/tunnel/fffleet-tunnel-keys');
const GOOD = 'restrict,port-forwarding,permitlisten="127.0.0.1:7101",command="/bin/false" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMq';

// Runs the helper with a fake curl that prints `reply`, so no orchestrator is needed.
function run(fp, reply) {
  const dir = mkdtempSync(join(tmpdir(), 'fffleet-keys-'));
  try {
    writeFileSync(join(dir, 'reply'), reply);
    writeFileSync(join(dir, 'curl'), '#!/bin/sh\ncat "$(dirname "$0")/reply"\n');
    chmodSync(join(dir, 'curl'), 0o755);
    const env = join(dir, 'tunnel.env');
    writeFileSync(env, 'FFFLEET_TUNNEL_URL=http://127.0.0.1:1\nFFFLEET_TUNNEL_TOKEN=test\n');
    const res = spawnSync('sh', [SCRIPT, fp], {
      env: { PATH: `${dir}:${process.env.PATH}`, FFFLEET_TUNNEL_ENV: env },
      encoding: 'utf8',
    });
    return { status: res.status, stdout: res.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('prints only well-formed key lines', () => {
  const reply = `${GOOD}\nno-pty ssh-ed25519 AAAA\nrestrict,port-forwarding,permitlisten="127.0.0.1:7102",command="/bin/sh" ssh-ed25519 X\n`;
  const res = run('SHA256:abc+/=', reply);
  assert.equal(res.status, 0);
  assert.equal(res.stdout, `${GOOD}\n`);
});

test('fails closed on a malformed fingerprint', () => {
  const res = run('SHA256:x;rm', `${GOOD}\n`);
  assert.equal(res.status, 0);
  assert.equal(res.stdout, '');
});

test('prints nothing for an empty reply', () => {
  const res = run('SHA256:abc', '');
  assert.equal(res.stdout, '');
});

test('prints nothing without a fingerprint argument', () => {
  const res = run('', `${GOOD}\n`);
  assert.equal(res.stdout, '');
});
