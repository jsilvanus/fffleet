// Runs deploy/tunnel/fffleet-tunnel-reaper for one pass with fake ss, ps, id and curl on PATH,
// so the process matching is checked without sshd. The pids used do not exist, so kill does nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('deploy/tunnel/fffleet-tunnel-reaper');
const TUNNEL_UID = '1001';

const FAKE_SS = `#!/bin/sh
d=$(dirname "$0")
port=$(printf '%s' "$*" | sed -n 's/.*sport = :\\([0-9]*\\).*/\\1/p')
pid=$(awk -v p="$port" '$1==p{print $2}' "$d/listeners")
[ -n "$pid" ] && echo "LISTEN 0 1 127.0.0.1:$port 0.0.0.0:* users:((\\"sshd\\",pid=$pid,fd=5))"
exit 0
`;

const FAKE_PS = `#!/bin/sh
d=$(dirname "$0")
pid=$(printf '%s' "$*" | sed -n 's/.*-p \\([0-9]*\\).*/\\1/p')
case "$*" in
  *uid=*) awk -v p="$pid" '$1==p{print $2}' "$d/owners" ;;
  *args=*) awk -v p="$pid" '$1==p{sub(/^[^ ]+ /, ""); print}' "$d/args" ;;
esac
exit 0
`;

const FAKE_ID = `#!/bin/sh
[ "$1" = "-u" ] && [ "$2" = "fftunnel" ] && echo ${TUNNEL_UID}
exit 0
`;

const FAKE_CURL = `#!/bin/sh
cat "$(dirname "$0")/revoked"
`;

/**
 * One reaper pass. `sessions` lines are [port, pid, uid or '', args]; the revoked list is `ports`.
 * Returns the reaper's stderr (its log lines).
 */
function reap(ports, sessions) {
  const dir = mkdtempSync(join(tmpdir(), 'fffleet-reaper-'));
  try {
    const put = (name, body, mode = 0o644) => {
      writeFileSync(join(dir, name), body);
      if (mode) chmodSync(join(dir, name), mode);
    };
    put('ss', FAKE_SS, 0o755);
    put('ps', FAKE_PS, 0o755);
    put('id', FAKE_ID, 0o755);
    put('curl', FAKE_CURL, 0o755);
    put('revoked', ports.map(p => `${p}\n`).join(''));
    put('listeners', sessions.map(([port, pid]) => `${port} ${pid}\n`).join(''));
    put('owners', sessions.map(([, pid, uid]) => `${pid} ${uid}\n`).join(''));
    put('args', sessions.map(([, pid, , args]) => `${pid} ${args}\n`).join(''));
    const env = join(dir, 'tunnel.env');
    put('tunnel.env', 'FFFLEET_TUNNEL_URL=http://127.0.0.1:1\nFFFLEET_TUNNEL_TOKEN=test\n', 0o644);
    const res = spawnSync('sh', [SCRIPT], {
      env: { PATH: `${dir}:${process.env.PATH}`, FFFLEET_TUNNEL_ENV: env, FFFLEET_REAPER_ONCE: '1' },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stderr;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ended = (log, port) => log.includes(`ending revoked tunnel on port ${port} `);

test('ends an OpenSSH 8 style session of the tunnel account (sshd: fftunnel@notty)', () => {
  const log = reap([2001], [[2001, 999901, TUNNEL_UID, 'sshd: fftunnel@notty']]);
  assert.ok(ended(log, 2001), log);
});

test('ends an OpenSSH 9.8+ style session (sshd-session: fftunnel@notty)', () => {
  const log = reap([2002], [[2002, 999902, TUNNEL_UID, 'sshd-session: fftunnel@notty']]);
  assert.ok(ended(log, 2002), log);
});

test('accepts the name without a session tag too', () => {
  const log = reap([2003], [[2003, 999903, TUNNEL_UID, 'sshd-session: fftunnel']]);
  assert.ok(ended(log, 2003), log);
});

test('does not match a different account whose name starts with the tunnel user (fftunnel2)', () => {
  const log = reap([2004], [[2004, 999904, '1002', 'sshd-session: fftunnel2@notty']]);
  assert.ok(!ended(log, 2004), log);
  assert.match(log, /not an fftunnel session/);
  const older = reap([2005], [[2005, 999905, '1002', 'sshd: fftunnel2@notty']]);
  assert.ok(!ended(older, 2005), older);
});

test('does not signal a session whose owner uid is not the tunnel account', () => {
  const log = reap([2006], [[2006, 999906, '0', 'sshd: fftunnel [priv]']]);
  assert.ok(!ended(log, 2006), log);
  assert.match(log, /owned by uid '0'/);
});

test('an empty owner is not accepted (the process is gone or unreadable)', () => {
  const log = reap([2007], [[2007, 999907, '', 'sshd: fftunnel@notty']]);
  assert.ok(!ended(log, 2007), log);
});

test('leaves any other process on a revoked port alone', () => {
  const log = reap([2008], [[2008, 999908, TUNNEL_UID, '/usr/bin/nc -l 2008']]);
  assert.ok(!ended(log, 2008), log);
  assert.match(log, /not touching it/);
});
