// `fffleet-orchestrator tunnels …`: talks to a running orchestrator over HTTP with an admin credential.
// No state file access, so it works from any host that can reach the orchestrator.

import { generateSecret } from 'fffleet';

const USAGE = `usage:
  fffleet-orchestrator tunnels list [--url <url>]
  fffleet-orchestrator tunnels revoke <worker-id> [--url <url>]
  fffleet-orchestrator tunnels forget <worker-id> [--url <url>]   (revoked enrolments only, after the port hold)
  fffleet-orchestrator tunnels enroll-token

Connection (env, or --url for the address):
  FFFLEET_ORCHESTRATOR_URL   e.g. https://fleet.example.org
  FFFLEET_ADMIN_TOKEN        an admin bearer token, or
  FFFLEET_ADMIN_CLIENT_ID + FFFLEET_ADMIN_CLIENT_SECRET   an admin client (client_credentials)`;

/** Parses `--name value` options out of args; returns { positional, opts }. */
function parseArgs(args) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      opts[args[i].slice(2)] = args[i + 1];
      i++;
    } else {
      positional.push(args[i]);
    }
  }
  return { positional, opts };
}

/** A bearer for the admin API: the static admin token, or a token from an admin client. */
async function adminBearer(env, url, f) {
  if (env.FFFLEET_ADMIN_TOKEN) return env.FFFLEET_ADMIN_TOKEN;
  if (!env.FFFLEET_ADMIN_CLIENT_ID || !env.FFFLEET_ADMIN_CLIENT_SECRET) {
    throw new Error('set FFFLEET_ADMIN_TOKEN, or FFFLEET_ADMIN_CLIENT_ID and FFFLEET_ADMIN_CLIENT_SECRET');
  }
  const res = await f(`${url}/v1/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.FFFLEET_ADMIN_CLIENT_ID, client_secret: env.FFFLEET_ADMIN_CLIENT_SECRET }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`login as ${env.FFFLEET_ADMIN_CLIENT_ID} failed: ${body.error_description ?? body.error ?? `HTTP ${res.status}`}`);
  return body.access_token;
}

async function api(base, path, { method = 'GET', env, f }) {
  const token = await adminBearer(env, base, f);
  const res = await f(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: ${body.error?.message ?? `HTTP ${res.status}`}`);
  return body;
}

/**
 * Runs one `tunnels` command. Returns the exit code.
 * @param {string[]} args              Everything after `tunnels`.
 * @param {object} [io]
 * @param {Record<string, string | undefined>} [io.env]
 * @param {typeof fetch} [io.fetch]
 * @param {(line: string) => void} [io.out]
 * @param {(line: string) => void} [io.err]
 */
export async function runTunnelsCommand(args, { env = process.env, fetch: f = globalThis.fetch, out = console.log, err = console.error } = {}) {
  const [sub, ...rest] = args;
  const { positional, opts } = parseArgs(rest);
  const base = (opts.url ?? env.FFFLEET_ORCHESTRATOR_URL ?? '').replace(/\/+$/, '');

  if (sub === 'enroll-token') {
    // Enrol tokens are not stored: this prints a new one for FFFLEET_ENROLL_TOKEN. Existing workers keep working.
    const token = generateSecret();
    out(token);
    err('Set FFFLEET_ENROLL_TOKEN to this value and restart the orchestrator. Workers already enrolled are not affected; new ones need the new token.');
    return 0;
  }
  if (!['list', 'revoke', 'forget'].includes(sub) || (['revoke', 'forget'].includes(sub) && !positional[0])) {
    err(USAGE);
    return 2;
  }
  if (!base) {
    err('set FFFLEET_ORCHESTRATOR_URL or pass --url');
    return 2;
  }
  try {
    if (sub === 'list') {
      const { tunnels } = await api(base, '/v1/tunnels', { env, f });
      if (!tunnels.length) {
        out('no tunnel enrolments');
        return 0;
      }
      out(['ID', 'PORT', 'CONNECTED', 'KEY EXPIRES', 'REVOKED'].join('\t'));
      for (const t of tunnels) {
        out([t.id, t.port, t.connected ? 'yes' : 'no', t.keyExpired ? `${t.keyExpiresAt} (expired)` : t.keyExpiresAt, t.revoked ? t.revokedAt : 'no'].join('\t'));
      }
      return 0;
    }
    const id = positional[0];
    if (sub === 'forget') {
      const r = await api(base, `/v1/tunnels/${encodeURIComponent(id)}/forget`, { method: 'POST', env, f });
      out(`tunnel enrolment of ${r.id} forgotten (port ${r.port} released); the worker can enrol again`);
      return 0;
    }
    const r = await api(base, `/v1/tunnels/${encodeURIComponent(id)}/revoke`, { method: 'POST', env, f });
    out(`tunnel of ${r.id} revoked (port ${r.port}); its worker is dropped and its jobs fail with WORKER_REVOKED`);
    return 0;
  } catch (e) {
    err(`fffleet-orchestrator tunnels: ${e.message}`);
    return 1;
  }
}
