import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiscoveryRegistration } from '../src/discovery-register.js';

const base = {
  baseUrl: 'https://catalogue.example/', clientId: 'fleet-dash', clientSecret: 'dash-secret', serviceId: 'fleet-main',
  name: 'Fleet', type: 'transcoder', venue: 'parish-wide', endpointUrl: 'https://fleet.example/fleet',
};

test('registers with the client credentials over HTTP Basic, with the service metadata', async () => {
  const calls = [];
  const reg = createDiscoveryRegistration({ ...base, fetch: async (url, init) => { calls.push({ url, init }); return { ok: true }; } });
  assert.equal(await reg.register(), true);
  const [{ url, init }] = calls;
  assert.equal(url, 'https://catalogue.example/api/v1/discovery/services/fleet-main');
  assert.equal(init.method, 'PUT');
  assert.equal(init.headers.authorization, `Basic ${Buffer.from('fleet-dash:dash-secret').toString('base64')}`);
  const body = JSON.parse(init.body);
  assert.equal(body.endpoint_url, 'https://fleet.example/fleet');
  assert.deepEqual(body.auth, { type: 'oidc', client_id: 'fleet-dash' });
});

test('a refused or unreachable catalogue is logged, never thrown', async () => {
  const logs = [];
  const refused = createDiscoveryRegistration({ ...base, log: m => logs.push(m), fetch: async () => ({ ok: false, status: 403, text: async () => 'forbidden' }) });
  assert.equal(await refused.register(), false);
  const down = createDiscoveryRegistration({ ...base, log: m => logs.push(m), fetch: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(await down.register(), false);
  assert.equal(logs.length, 2);
});

test('validates the service id and metadata before anything is sent', () => {
  assert.throws(() => createDiscoveryRegistration({ ...base, serviceId: 'Bad ID' }), /service id/);
  assert.throws(() => createDiscoveryRegistration({ ...base, venue: 'Parish Wide' }), /type and venue/);
  assert.throws(() => createDiscoveryRegistration({ ...base, endpointUrl: '' }), /endpointUrl/);
});
