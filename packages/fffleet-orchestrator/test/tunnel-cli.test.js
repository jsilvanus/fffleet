import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTunnelsCommand } from '../src/tunnel-cli.js';

/** A fake orchestrator: records calls, answers from a table. */
function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', auth: init.headers?.authorization ?? null, body: init.body });
    const path = new URL(url).pathname;
    const hit = routes[`${init.method ?? 'GET'} ${path}`];
    if (!hit) return new Response(JSON.stringify({ error: { message: 'no route' } }), { status: 404 });
    return new Response(JSON.stringify(hit.body), { status: hit.status ?? 200 });
  };
  return { f, calls };
}

const run = (args, env, f) => {
  const out = [];
  const err = [];
  return runTunnelsCommand(args, { env, fetch: f, out: l => out.push(l), err: l => err.push(l) })
    .then(code => ({ code, out, err }));
};

test('tunnels list prints the table with an admin token', async () => {
  const { f, calls } = fakeFetch({
    'GET /v1/tunnels': { body: { tunnels: [{ id: 'pi-1', port: 7100, connected: true, keyExpiresAt: '2027-01-01T00:00:00.000Z', keyExpired: false, revoked: false, revokedAt: null }] } },
  });
  const r = await run(['list'], { FFFLEET_ORCHESTRATOR_URL: 'https://fleet.example', FFFLEET_ADMIN_TOKEN: 'adm' }, f);
  assert.equal(r.code, 0);
  assert.equal(calls[0].auth, 'Bearer adm');
  assert.match(r.out[1], /^pi-1\t7100\tyes\t2027-01-01/);
});

test('tunnels revoke posts to the revoke endpoint', async () => {
  const { f, calls } = fakeFetch({
    'POST /v1/tunnels/pi-1/revoke': { body: { id: 'pi-1', port: 7100, revokedAt: '2026-12-06T00:00:00.000Z', connected: false } },
  });
  const r = await run(['revoke', 'pi-1', '--url', 'https://fleet.example/'], { FFFLEET_ADMIN_TOKEN: 'adm' }, f);
  assert.equal(r.code, 0);
  assert.equal(calls[0].url, 'https://fleet.example/v1/tunnels/pi-1/revoke');
  assert.match(r.out[0], /tunnel of pi-1 revoked \(port 7100\)/);
});

test('tunnels forget posts to the forget endpoint', async () => {
  const { f, calls } = fakeFetch({
    'POST /v1/tunnels/pi-1/forget': { body: { id: 'pi-1', port: 7100, forgotten: true } },
  });
  const r = await run(['forget', 'pi-1', '--url', 'https://fleet.example/'], { FFFLEET_ADMIN_TOKEN: 'adm' }, f);
  assert.equal(r.code, 0);
  assert.equal(calls[0].url, 'https://fleet.example/v1/tunnels/pi-1/forget');
  assert.match(r.out[0], /tunnel enrolment of pi-1 forgotten \(port 7100 released\)/);
});

test('tunnels forget without an id is a usage error', async () => {
  const r = await run(['forget'], { FFFLEET_ORCHESTRATOR_URL: 'https://x' }, () => { throw new Error('no network expected'); });
  assert.equal(r.code, 2);
});

test('admin client credentials are exchanged for a token first', async () => {
  const { f, calls } = fakeFetch({
    'POST /v1/auth/token': { body: { access_token: 'tok-from-login' } },
    'GET /v1/tunnels': { body: { tunnels: [] } },
  });
  const r = await run(['list'], { FFFLEET_ORCHESTRATOR_URL: 'https://fleet.example', FFFLEET_ADMIN_CLIENT_ID: 'ops', FFFLEET_ADMIN_CLIENT_SECRET: 's' }, f);
  assert.equal(r.code, 0);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[1].auth, 'Bearer tok-from-login');
  assert.deepEqual(r.out, ['no tunnel enrolments']);
});

test('a refused request is reported with its message and exit code 1', async () => {
  const { f } = fakeFetch({ 'POST /v1/tunnels/nope/revoke': { status: 404, body: { error: { message: 'no tunnel enrolment with that id' } } } });
  const r = await run(['revoke', 'nope'], { FFFLEET_ORCHESTRATOR_URL: 'https://fleet.example', FFFLEET_ADMIN_TOKEN: 'adm' }, f);
  assert.equal(r.code, 1);
  assert.match(r.err[0], /no tunnel enrolment with that id/);
});

test('enroll-token prints a new secret and says it is not stored', async () => {
  const r = await run(['enroll-token'], {}, () => { throw new Error('no network expected'); });
  assert.equal(r.code, 0);
  assert.ok(r.out[0].length >= 40);
  assert.match(r.err[0], /FFFLEET_ENROLL_TOKEN/);
});

test('missing URL, missing credentials and bad usage exit 2 or 1 without a request', async () => {
  const none = () => { throw new Error('no network expected'); };
  assert.equal((await run(['list'], { FFFLEET_ADMIN_TOKEN: 'a' }, none)).code, 2);
  const noCreds = await run(['list'], { FFFLEET_ORCHESTRATOR_URL: 'https://x' }, none);
  assert.equal(noCreds.code, 1);
  assert.match(noCreds.err[0], /FFFLEET_ADMIN_TOKEN/);
  assert.equal((await run(['revoke'], { FFFLEET_ORCHESTRATOR_URL: 'https://x' }, none)).code, 2);
  assert.equal((await run(['frobnicate'], {}, none)).code, 2);
});
