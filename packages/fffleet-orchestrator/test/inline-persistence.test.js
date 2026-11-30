// Inline results are not persisted: the state file keeps a job's summary, not its payload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteJobStore } from '../src/job-store.js';

// The state file needs node:sqlite (Node 22.13 or later); older Node versions skip this test.
const hasSqlite = await import('node:sqlite').then(() => true, () => false);

test('the state file keeps an inline output summary but not its data or base64', { skip: !hasSqlite && 'node:sqlite is not available' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fffleet-state-'));
  const store = await openSqliteJobStore(join(dir, 'state.db'));
  try {
    const report = { generalFlashes: { count: 2 } };
    const outputs = [
      { name: 'report', uri: 'inline:', bytes: 30, contentType: 'application/json', data: report },
      { name: 'raw', uri: 'inline:', bytes: 4, base64: 'AAAA' },
      { name: 'vid', uri: 'file:///x.mp4', bytes: 9 },
    ];
    store.save({
      id: 'j1', order: 1, final: true, spec: { id: 'j1' }, state: 'succeeded', outputs,
      history: [{ seq: 1, state: 'succeeded', outputs }],
    });
    const [saved] = store.loadAll();
    assert.deepEqual(saved.outputs, [
      { name: 'report', uri: 'inline:', bytes: 30, contentType: 'application/json' },
      { name: 'raw', uri: 'inline:', bytes: 4 },
      { name: 'vid', uri: 'file:///x.mp4', bytes: 9 },
    ]);
    assert.equal(JSON.stringify(saved).includes('generalFlashes'), false);
    assert.equal(JSON.stringify(saved).includes('AAAA'), false);
  } finally {
    store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
});
