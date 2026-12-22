#!/usr/bin/env node
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { SCOPES, generateSecret, hashSecret } from 'fffleet';
import { loadConfig, parseDuration } from '../src/config.js';
import { createOrchestrator } from '../src/orchestrator.js';
import { createCatalogueDiscovery } from '../src/peers.js';
import { runTunnelsCommand } from '../src/tunnel-cli.js';
import { runStateCommand } from '../src/state-backup.js';

const env = process.env;
const log = msg => console.log(`[fffleet-orchestrator] ${msg}`);

if (process.argv[2] === 'add-client') {
  await addClient(process.argv.slice(3));
  process.exit(0);
}

// backup <dir> / restore <dir>: the state file, the clients file and (with a flag) the signing key. See docs/operations.md.
if (process.argv[2] === 'backup' || process.argv[2] === 'restore') {
  process.exit(await runStateCommand(process.argv.slice(2)));
}

if (process.argv[2] === 'tunnels') {
  process.exit(await runTunnelsCommand(process.argv.slice(3)));
}

let scaling = null;
let placement = [];
const configPath = env.FFFLEET_CONFIG || (process.argv[2] === '--config' ? process.argv[3] : null);
if (configPath) {
  try {
    const config = loadConfig(configPath);
    placement = config.placement;
    // Without pools there is nothing to scale: workers just register (a Pi with static workers, for example).
    scaling = config.pools.length ? config : null;
  } catch (err) {
    console.error(`[fffleet-orchestrator] ${err.message}`);
    process.exit(1);
  }
}

// Tokens from an external OIDC issuer (service tokens). FFFLEET_OIDC_AUDIENCE is this orchestrator's resource identifier.
const oidc = env.FFFLEET_OIDC_ISSUER
  ? {
      issuer: env.FFFLEET_OIDC_ISSUER,
      jwksUrl: env.FFFLEET_OIDC_JWKS_URL,
      audience: env.FFFLEET_OIDC_AUDIENCE,
      scopes: env.FFFLEET_OIDC_SCOPES || null,
      workerIdPrefix: env.FFFLEET_OIDC_WORKER_ID_PREFIX || null,
      // The orchestrator's own login for calling workers: FFFLEET_OIDC_DISPATCH_RESOURCE is the workers' audience.
      dispatch: env.FFFLEET_OIDC_DISPATCH_CLIENT_ID
        ? {
            tokenUrl: env.FFFLEET_OIDC_TOKEN_URL,
            clientId: env.FFFLEET_OIDC_DISPATCH_CLIENT_ID,
            clientSecret: env.FFFLEET_OIDC_DISPATCH_CLIENT_SECRET,
            resource: env.FFFLEET_OIDC_DISPATCH_RESOURCE || undefined,
            scope: env.FFFLEET_OIDC_DISPATCH_SCOPE || undefined,
          }
        : null,
    }
  : null;
if (oidc && !(oidc.jwksUrl && oidc.audience)) {
  console.error('[fffleet-orchestrator] FFFLEET_OIDC_ISSUER needs FFFLEET_OIDC_JWKS_URL and FFFLEET_OIDC_AUDIENCE');
  process.exit(1);
}
if (oidc?.dispatch && !(oidc.dispatch.tokenUrl && oidc.dispatch.clientSecret)) {
  console.error('[fffleet-orchestrator] FFFLEET_OIDC_DISPATCH_CLIENT_ID needs FFFLEET_OIDC_TOKEN_URL and FFFLEET_OIDC_DISPATCH_CLIENT_SECRET');
  process.exit(1);
}

// Dashboard login through an OIDC issuer (authorization code + PKCE). Off unless FFFLEET_LOGIN_OIDC_ISSUER is set.
// Groups in the ID token map to fffleet scopes, e.g. FFFLEET_LOGIN_OIDC_GROUP_MAP=fleet-admins=admin,fleet-viewers=metrics.
const oidcLogin = env.FFFLEET_LOGIN_OIDC_ISSUER
  ? {
      issuer: env.FFFLEET_LOGIN_OIDC_ISSUER,
      clientId: env.FFFLEET_LOGIN_OIDC_CLIENT_ID,
      clientSecret: env.FFFLEET_LOGIN_OIDC_CLIENT_SECRET,
      redirectUri: env.FFFLEET_LOGIN_OIDC_REDIRECT_URI,
      uiUrl: env.FFFLEET_LOGIN_OIDC_UI_URL || undefined,
      scopes: env.FFFLEET_LOGIN_OIDC_SCOPES || undefined,
      groupsClaim: env.FFFLEET_LOGIN_OIDC_GROUPS_CLAIM || undefined,
      groupMap: env.FFFLEET_LOGIN_OIDC_GROUP_MAP || null,
      tokenAuth: env.FFFLEET_LOGIN_OIDC_TOKEN_AUTH || undefined,
    }
  : null;
if (oidcLogin && !(oidcLogin.clientId && oidcLogin.clientSecret && oidcLogin.redirectUri && oidcLogin.groupMap)) {
  console.error('[fffleet-orchestrator] FFFLEET_LOGIN_OIDC_ISSUER needs FFFLEET_LOGIN_OIDC_CLIENT_ID, _CLIENT_SECRET, _REDIRECT_URI and _GROUP_MAP');
  process.exit(1);
}

// Optional self-registration in a discovery catalogue with the OIDC client's own credentials. Off unless FFFLEET_DISCOVERY_URL is set.
const discovery = env.FFFLEET_DISCOVERY_URL
  ? {
      baseUrl: env.FFFLEET_DISCOVERY_URL,
      clientId: env.FFFLEET_DISCOVERY_CLIENT_ID || env.FFFLEET_LOGIN_OIDC_CLIENT_ID,
      clientSecret: env.FFFLEET_DISCOVERY_CLIENT_SECRET || env.FFFLEET_LOGIN_OIDC_CLIENT_SECRET,
      serviceId: env.FFFLEET_DISCOVERY_SERVICE_ID,
      name: env.FFFLEET_DISCOVERY_NAME,
      type: env.FFFLEET_DISCOVERY_TYPE,
      venue: env.FFFLEET_DISCOVERY_VENUE,
      endpointUrl: env.FFFLEET_DISCOVERY_ENDPOINT_URL,
      capabilities: env.FFFLEET_DISCOVERY_CAPABILITIES ? env.FFFLEET_DISCOVERY_CAPABILITIES.split(',').map(s => s.trim()).filter(Boolean) : undefined,
      refreshMs: env.FFFLEET_DISCOVERY_REFRESH ? parseDuration(env.FFFLEET_DISCOVERY_REFRESH, 'FFFLEET_DISCOVERY_REFRESH') : undefined,
    }
  : null;

// Workers behind NAT enrol with FFFLEET_ENROLL_TOKEN and reach the orchestrator through an ssh -R tunnel to FFFLEET_TUNNEL_HOST.
const tunnel = env.FFFLEET_ENROLL_TOKEN || env.FFFLEET_TUNNEL_HOST || env.FFFLEET_TUNNEL_TOKEN
  ? {
      enrollToken: env.FFFLEET_ENROLL_TOKEN || null,
      // The sshd host's helpers (deploy/tunnel) read authorized keys and revoked ports with this, and nothing else.
      sshdToken: env.FFFLEET_TUNNEL_TOKEN || null,
      host: env.FFFLEET_TUNNEL_HOST || null,
      sshPort: Number(env.FFFLEET_TUNNEL_SSH_PORT ?? 22),
      user: env.FFFLEET_TUNNEL_USER || 'fftunnel',
      bind: env.FFFLEET_TUNNEL_BIND || '127.0.0.1',
      ports: env.FFFLEET_TUNNEL_PORTS || undefined,
      keyTtlMs: env.FFFLEET_TUNNEL_KEY_TTL ? parseDuration(env.FFFLEET_TUNNEL_KEY_TTL, 'FFFLEET_TUNNEL_KEY_TTL') : undefined,
      hostKeys: env.FFFLEET_TUNNEL_HOST_KEYS_FILE ? readHostKeys(env.FFFLEET_TUNNEL_HOST_KEYS_FILE) : [],
    }
  : null;

// Peer federation: other orchestrators this one may relay a job to when it cannot place it. Off unless FFFLEET_PEER_ID is set.
// FFFLEET_PEERS is a JSON list of { id, url, token }; FFFLEET_PEER_DISCOVERY_URL adds peers from a service catalogue.
let peers = null;
if (env.FFFLEET_PEER_ID) {
  let listed = [];
  try {
    listed = env.FFFLEET_PEERS ? JSON.parse(env.FFFLEET_PEERS) : [];
  } catch (err) {
    console.error(`[fffleet-orchestrator] FFFLEET_PEERS is not JSON: ${err.message}`);
    process.exit(1);
  }
  peers = {
    selfId: env.FFFLEET_PEER_ID,
    peers: listed,
    discover: env.FFFLEET_PEER_DISCOVERY_URL
      ? createCatalogueDiscovery({ baseUrl: env.FFFLEET_PEER_DISCOVERY_URL, type: env.FFFLEET_PEER_TYPE || 'fleet', environment: env.FFFLEET_PEER_ENVIRONMENT || null, token: env.FFFLEET_PEER_TOKEN || null })
      : undefined,
    // Tunnus client-credentials for calls to peers (scope fleet:submit, minted per peer audience). Off unless the token URL is set.
    auth: env.FFFLEET_PEER_TOKEN_URL
      ? { tokenUrl: env.FFFLEET_PEER_TOKEN_URL, clientId: env.FFFLEET_PEER_CLIENT_ID, clientSecret: env.FFFLEET_PEER_CLIENT_SECRET, scope: env.FFFLEET_PEER_SCOPE || 'fleet:submit' }
      : null,
  };
}

const orchestrator = createOrchestrator({
  peers,
  oidc,
  oidcLogin,
  discovery,
  scaling,
  tunnel,
  placement,
  port: Number(env.PORT ?? 5000),
  host: env.HOST ?? '0.0.0.0',
  token: env.FFFLEET_TOKEN || null,
  clients: env.FFFLEET_CLIENTS_FILE || null,
  signingKeyFile: env.FFFLEET_SIGNING_KEY_FILE || null,
  tokenTtlSeconds: Number(env.FFFLEET_TOKEN_TTL_SECONDS ?? 3600),
  workerToken: env.FFFLEET_WORKER_TOKEN || null,
  heartbeatTimeoutMs: Number(env.FFFLEET_HEARTBEAT_TIMEOUT_MS ?? 15000),
  maxQueued: Number(env.FFFLEET_MAX_QUEUED ?? 1000),
  stateFile: env.FFFLEET_STATE_FILE || null,
  adoptGraceMs: Number(env.FFFLEET_ADOPT_GRACE_MS ?? 30000),
  log,
});

await orchestrator.start();
if (scaling && !env.FFFLEET_SIGNING_KEY_FILE && !scaling.autoscale.joinSecret && scaling.pools.some(p => p.provider !== 'process')) {
  log('no FFFLEET_SIGNING_KEY_FILE or autoscale.joinSecret: workers started before a restart cannot rejoin and are removed after the boot timeout');
}
if (env.FFFLEET_CLIENTS_FILE && !env.FFFLEET_SIGNING_KEY_FILE) log('FFFLEET_SIGNING_KEY_FILE is not set: tokens stop working when the orchestrator restarts, and apps log in again');

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, async () => {
    log(`${sig}: stopping`);
    await orchestrator.stop();
    process.exit(0);
  });
}

/** The sshd host's public keys (one `ssh-…` line each), which workers pin for their tunnel. */
function readHostKeys(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .map(l => {
      if (!/^ssh-[a-z0-9@.-]+ [A-Za-z0-9+/=]+$/.test(l)) throw new Error(`${file}: not an ssh public key line: ${l.slice(0, 40)}`);
      return l;
    });
}

/**
 * fffleet-orchestrator add-client <id> [--scope jobs,metrics] [--file clients.json]
 * Adds (or replaces) an app in the clients file and prints its secret once.
 */
async function addClient(args) {
  const id = args[0];
  const opt = name => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const file = opt('file') ?? env.FFFLEET_CLIENTS_FILE;
  const scopes = (opt('scope') ?? 'jobs').split(',').map(s => s.trim()).filter(Boolean);
  if (!id || id.startsWith('--') || !file) {
    console.error('usage: fffleet-orchestrator add-client <id> [--scope jobs,metrics,admin] [--file clients.json]\n(the file defaults to FFFLEET_CLIENTS_FILE)');
    process.exit(2);
  }
  for (const s of scopes) {
    if (!SCOPES.includes(s)) {
      console.error(`unknown scope "${s}"; scopes are ${SCOPES.join(', ')}`);
      process.exit(2);
    }
  }
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { clients: [] };
  data.clients = (data.clients ?? []).filter(c => c.id !== id);
  const secret = generateSecret();
  data.clients.push({ id, secretHash: await hashSecret(secret), scopes });
  // Written beside the file and renamed, so a running orchestrator never reads half a file.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  console.log(`client ${id} (${scopes.join(', ')}) written to ${file}`);
  console.log(`client secret (shown once): ${secret}`);
}
