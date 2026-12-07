// Backup and restore of an orchestrator's state: the state file (jobs and tunnel enrolments), the clients file
// and, only on request, the signing key. Run it with the orchestrator stopped for a restore; a backup is safe while it runs.

import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MANIFEST = 'manifest.json';
const FORMAT = 1;
const STATE = 'state.sqlite';
const CLIENTS = 'clients.json';
const KEY = 'signing-key.pem';

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const sqlString = s => `'${String(s).replace(/'/g, "''")}'`;

async function openDb(file) {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(file);
}

/**
 * Writes a backup into a new directory: `state.sqlite` (a consistent copy made with VACUUM INTO, so it is safe while the
 * orchestrator writes), `clients.json` when there is a clients file, `signing-key.pem` only with `withSigningKey`, and a
 * `manifest.json` with checksums.
 *
 * @returns {Promise<{ dir: string, files: string[], signingKey: boolean }>}
 */
export async function backupState({ dir, stateFile, clientsFile = null, signingKeyFile = null, withSigningKey = false }) {
  if (!dir) throw new Error('backup needs a directory that does not exist yet');
  if (!stateFile) throw new Error('backup needs FFFLEET_STATE_FILE: the state file holds the jobs and the tunnel enrolments');
  if (!existsSync(stateFile)) throw new Error(`state file ${stateFile} does not exist`);
  if (withSigningKey && !(signingKeyFile && existsSync(signingKeyFile))) throw new Error('--with-signing-key needs FFFLEET_SIGNING_KEY_FILE to exist');
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty: choose a new directory`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const files = {};
  const db = await openDb(stateFile);
  try {
    db.exec(`VACUUM INTO ${sqlString(join(dir, STATE))}`);
  } finally {
    db.close();
  }
  files[STATE] = { sha256: sha256(join(dir, STATE)) };

  if (clientsFile && existsSync(clientsFile)) {
    copyFileSync(clientsFile, join(dir, CLIENTS));
    chmodSync(join(dir, CLIENTS), 0o600);
    files[CLIENTS] = { sha256: sha256(join(dir, CLIENTS)) };
  }
  if (withSigningKey) {
    copyFileSync(signingKeyFile, join(dir, KEY));
    chmodSync(join(dir, KEY), 0o600);
    files[KEY] = { sha256: sha256(join(dir, KEY)) };
  }
  writeFileSync(join(dir, MANIFEST), `${JSON.stringify({ format: FORMAT, createdAt: new Date().toISOString(), files, signingKey: withSigningKey }, null, 2)}\n`, { mode: 0o600 });
  return { dir, files: Object.keys(files), signingKey: withSigningKey };
}

/**
 * Puts a backup back in place. Checks every checksum first, and an integrity check on the state copy. Refuses to replace an
 * existing file unless `force` is set. The signing key is restored only with `withSigningKey`; without it the key on this host
 * (if any) stays, and if there is none a new one is made at start, which invalidates every token issued before.
 *
 * @returns {Promise<{ restored: string[], signingKey: 'restored' | 'kept' | 'absent' }>}
 */
export async function restoreState({ dir, stateFile, clientsFile = null, signingKeyFile = null, withSigningKey = false, force = false }) {
  const manifestFile = join(dir, MANIFEST);
  if (!existsSync(manifestFile)) throw new Error(`${dir} has no ${MANIFEST}: not a backup written by backup`);
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  if (manifest.format !== FORMAT) throw new Error(`backup format ${manifest.format} is not supported (this one reads ${FORMAT})`);
  for (const [name, { sha256: expected }] of Object.entries(manifest.files ?? {})) {
    const path = join(dir, name);
    if (!existsSync(path)) throw new Error(`${name} is listed in the manifest but missing from ${dir}`);
    if (sha256(path) !== expected) throw new Error(`${name} does not match its checksum: the backup is damaged, restore from an older one`);
  }
  if (!manifest.files?.[STATE]) throw new Error('the backup has no state file');
  if (withSigningKey && !manifest.files?.[KEY]) throw new Error('this backup has no signing key (it was taken without --with-signing-key)');
  if (withSigningKey && !signingKeyFile) throw new Error('--with-signing-key needs FFFLEET_SIGNING_KEY_FILE (where the key goes)');
  if (manifest.files?.[CLIENTS] && !clientsFile) throw new Error('the backup has a clients file: set FFFLEET_CLIENTS_FILE to say where it goes');

  // The state copy must be sound before anything is replaced.
  const check = await openDb(join(dir, STATE));
  try {
    const result = check.prepare('PRAGMA integrity_check').get();
    if (String(Object.values(result)[0]) !== 'ok') throw new Error('the state copy in the backup fails SQLite integrity_check');
  } finally {
    check.close();
  }

  const plan = [[STATE, stateFile]];
  if (manifest.files[CLIENTS]) plan.push([CLIENTS, clientsFile]);
  if (withSigningKey) plan.push([KEY, signingKeyFile]);
  for (const [, target] of plan) {
    if (existsSync(target) && !force) throw new Error(`${target} exists: stop the orchestrator and pass --force to replace it`);
  }

  const restored = [];
  for (const [name, target] of plan) {
    const tmp = `${target}.restore-${process.pid}.tmp`;
    copyFileSync(join(dir, name), tmp);
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
    restored.push(name);
  }
  // A WAL or shared-memory file left beside the old state file would be replayed onto the restored copy.
  if (plan.some(([name]) => name === STATE)) {
    for (const suffix of ['-wal', '-shm']) rmSync(`${stateFile}${suffix}`, { force: true });
  }
  return { restored, signingKey: withSigningKey ? 'restored' : existsSync(signingKeyFile ?? '') ? 'kept' : 'absent' };
}

/**
 * The `backup` and `restore` commands of fffleet-orchestrator. Returns the exit code.
 *   backup <dir> [--with-signing-key]
 *   restore <dir> [--with-signing-key] [--force]
 * Paths come from FFFLEET_STATE_FILE, FFFLEET_CLIENTS_FILE and FFFLEET_SIGNING_KEY_FILE.
 */
export async function runStateCommand(args, env = process.env, log = console.log, err = console.error) {
  const [command, ...rest] = args;
  const dir = rest.find(a => !a.startsWith('--'));
  const flags = new Set(rest.filter(a => a.startsWith('--')));
  const known = ['--with-signing-key', '--force'];
  const bad = [...flags].filter(f => !known.includes(f));
  if (!dir || bad.length) {
    err(`usage: fffleet-orchestrator ${command} <dir> [--with-signing-key]${command === 'restore' ? ' [--force]' : ''}`);
    return 2;
  }
  const paths = {
    stateFile: env.FFFLEET_STATE_FILE || null,
    clientsFile: env.FFFLEET_CLIENTS_FILE || null,
    signingKeyFile: env.FFFLEET_SIGNING_KEY_FILE || null,
    withSigningKey: flags.has('--with-signing-key'),
  };
  try {
    if (command === 'backup') {
      const out = await backupState({ dir, ...paths });
      log(`backup written to ${out.dir}: ${out.files.join(', ')}`);
      log(out.signingKey ? 'the signing key is in the backup: keep this directory as secret as the key' : 'no signing key in the backup (add --with-signing-key to include it)');
      return 0;
    }
    if (command === 'restore') {
      if (!paths.stateFile) throw new Error('restore needs FFFLEET_STATE_FILE');
      const out = await restoreState({ dir, ...paths, force: flags.has('--force') });
      log(`restored ${out.restored.join(', ')} from ${dir}; signing key ${out.signingKey}`);
      log('start the orchestrator again; tokens are checked against the signing key it finds');
      return 0;
    }
  } catch (e) {
    err(`${command} failed: ${e.message}`);
    return 1;
  }
  err(`unknown command ${command}`);
  return 2;
}
