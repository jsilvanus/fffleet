import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { backupState, restoreState, runStateCommand } from '../src/state-backup.js';

// node:sqlite arrived in Node 22.13; on older Node these tests are skipped (the package needs 22.13 for a state file).
const SQLITE = await import('node:sqlite').then(() => true, () => false);
const t = (name, fn) => test(name, { skip: !SQLITE }, fn);

let root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'fffleet-state-'));
});
after(() => rm(root, { recursive: true, force: true }));

/** A state file as the orchestrator writes it (WAL), with two rows and a clients file and a key. */
async function liveDeployment(name) {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(d, 'state.sqlite'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, ord INTEGER NOT NULL, final INTEGER NOT NULL, data TEXT NOT NULL)');
  db.exec("INSERT INTO jobs VALUES ('job_a', 1, 1, '{}'), ('job_b', 2, 0, '{}')");
  // The database stays open, so the WAL holds the newest rows: the backup must still see them.
  writeFileSync(join(d, 'clients.json'), '{"clients":[{"id":"sissi"}]}\n');
  writeFileSync(join(d, 'signing.pem'), 'PRIVATE KEY BYTES');
  return { d, db, state: join(d, 'state.sqlite'), clients: join(d, 'clients.json'), key: join(d, 'signing.pem') };
}

const rows = async file => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    return db.prepare('SELECT id FROM jobs ORDER BY ord').all().map(r => r.id);
  } finally {
    db.close();
  }
};

t('a backup holds a consistent copy of the state, the clients file, and no key unless asked', async () => {
  const live = await liveDeployment('live1');
  const dir = join(root, 'bk1');
  try {
    const out = await backupState({ dir, stateFile: live.state, clientsFile: live.clients, signingKeyFile: live.key });
    assert.deepEqual(out.files.sort(), ['clients.json', 'state.sqlite']);
    assert.equal(existsSync(join(dir, 'signing-key.pem')), false);
    assert.deepEqual(await rows(join(dir, 'state.sqlite')), ['job_a', 'job_b']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).signingKey, false);
  } finally {
    live.db.close();
  }
});

t('with withSigningKey the key is copied too; a backup never overwrites a directory', async () => {
  const live = await liveDeployment('live2');
  const dir = join(root, 'bk2');
  try {
    await backupState({ dir, stateFile: live.state, clientsFile: live.clients, signingKeyFile: live.key, withSigningKey: true });
    assert.equal(readFileSync(join(dir, 'signing-key.pem'), 'utf8'), 'PRIVATE KEY BYTES');
    await assert.rejects(backupState({ dir, stateFile: live.state, clientsFile: live.clients }), /not empty/);
  } finally {
    live.db.close();
  }
});

t('restore puts the state and clients back, leaves the key alone without the flag, and removes stale WAL files', async () => {
  const live = await liveDeployment('live3');
  const dir = join(root, 'bk3');
  await backupState({ dir, stateFile: live.state, clientsFile: live.clients, signingKeyFile: live.key, withSigningKey: true });
  live.db.close();

  const target = join(root, 'new-host');
  mkdirSync(target);
  const state = join(target, 'state.sqlite');
  const clients = join(target, 'clients.json');
  const key = join(target, 'signing.pem');
  writeFileSync(`${state}-wal`, 'STALE');
  writeFileSync(`${state}-shm`, 'STALE');
  writeFileSync(key, 'KEY ON THIS HOST');

  // Existing files are not replaced without force.
  writeFileSync(state, 'old');
  await assert.rejects(restoreState({ dir, stateFile: state, clientsFile: clients, signingKeyFile: key }), /--force/);
  // Without the flag the key on this host is kept.
  const first = await restoreState({ dir, stateFile: state, clientsFile: clients, signingKeyFile: key, force: true });
  assert.equal(first.signingKey, 'kept');
  assert.equal(readFileSync(key, 'utf8'), 'KEY ON THIS HOST');
  assert.deepEqual(await rows(state), ['job_a', 'job_b']);
  assert.equal(existsSync(`${state}-wal`), false);
  assert.equal(readFileSync(clients, 'utf8'), '{"clients":[{"id":"sissi"}]}\n');

  rmSync(key);
  const withKey = await restoreState({ dir, stateFile: state, clientsFile: clients, signingKeyFile: key, withSigningKey: true, force: true });
  assert.equal(withKey.signingKey, 'restored');
  assert.equal(readFileSync(key, 'utf8'), 'PRIVATE KEY BYTES');
});

t('a damaged backup is refused before anything is replaced', async () => {
  const live = await liveDeployment('live4');
  const dir = join(root, 'bk4');
  await backupState({ dir, stateFile: live.state, clientsFile: live.clients });
  live.db.close();
  writeFileSync(join(dir, 'clients.json'), '{"clients":[]}');
  const target = join(root, 'damaged-host');
  mkdirSync(target);
  await assert.rejects(restoreState({ dir, stateFile: join(target, 'state.sqlite'), clientsFile: join(target, 'clients.json') }), /checksum/);
  assert.equal(existsSync(join(target, 'state.sqlite')), false);
});

t('the command line: usage errors exit 2, a backup and a restore exit 0', async () => {
  const errs = [];
  assert.equal(await runStateCommand(['backup'], {}, () => {}, m => errs.push(m)), 2);
  assert.equal(await runStateCommand(['restore', 'x', '--bogus'], {}, () => {}, m => errs.push(m)), 2);
  const live = await liveDeployment('live5');
  const dir = join(root, 'bk5');
  const logs = [];
  try {
    const env = { FFFLEET_STATE_FILE: live.state, FFFLEET_CLIENTS_FILE: live.clients, FFFLEET_SIGNING_KEY_FILE: live.key };
    assert.equal(await runStateCommand(['backup', dir, '--with-signing-key'], env, m => logs.push(m), m => errs.push(m)), 0);
    assert.ok(logs.some(l => l.includes('signing key is in the backup')));
    const target = join(root, 'cli-host');
    mkdirSync(target);
    const env2 = { FFFLEET_STATE_FILE: join(target, 'state.sqlite'), FFFLEET_CLIENTS_FILE: join(target, 'clients.json'), FFFLEET_SIGNING_KEY_FILE: join(target, 'k.pem') };
    assert.equal(await runStateCommand(['restore', dir, '--with-signing-key'], env2, m => logs.push(m), m => errs.push(m)), 0);
    assert.equal(readFileSync(join(target, 'k.pem'), 'utf8'), 'PRIVATE KEY BYTES');
  } finally {
    live.db.close();
  }
});
