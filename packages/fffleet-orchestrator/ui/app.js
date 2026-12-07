// The fffleet orchestrator dashboard. Logs in with a client (client credentials), then polls the
// job API once a second. The token lives in sessionStorage: it ends with the tab and the log-out button.

import { describeTunnel } from './tunnel-model.js';

// The API is reached relative to this script, which sits in <base>/ui/, so the dashboard works behind a reverse proxy
// that serves it under a prefix (for example /fleet/ui/ with /fleet/v1/ for the API). Never use a root-relative URL here.
const api = path => new URL(`..${path}`, import.meta.url).href;

const POLL_MS = 1000;
const KEY = 'fffleet-ui-token';
const $ = id => document.getElementById(id);

let token = readToken();
let timer = null;

function readToken() {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function writeToken(value) {
  token = value;
  try {
    if (value) sessionStorage.setItem(KEY, value);
    else sessionStorage.removeItem(KEY);
  } catch {
    // Private windows can refuse storage; the page then keeps the token in memory only.
  }
}

/** Shows the login form or the dashboard. */
function show(view) {
  $('login').hidden = view !== 'login';
  $('dashboard').hidden = view !== 'dashboard';
  $('logout').hidden = view !== 'dashboard';
}

async function login(form) {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: form.get('client_id'),
    client_secret: form.get('client_secret'),
  });
  const res = await fetch(api('/v1/auth/token'), { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw new Error(json.error_description ?? `login failed (HTTP ${res.status})`);
  writeToken(json.access_token);
}

function logout(message = '') {
  clearTimeout(timer);
  timer = null;
  writeToken(null);
  $('login-error').textContent = message;
  show('login');
}

/** GET with the token. Returns null when the token is no longer accepted. */
async function get(path) {
  const res = await fetch(api(path), { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 401) return null;
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

const sum = (obj = {}) => Object.values(obj).reduce((a, b) => a + b, 0);

/** The totals the dashboard shows, computed from the registered workers. */
function summarise(workers) {
  const hosts = new Set(workers.map(w => safeHost(w.url)));
  const kinds = {};
  const pools = {};
  let slots = 0;
  let used = 0;
  for (const w of workers) {
    const total = sum(w.slots);
    const busy = sum(w.used);
    slots += total;
    used += busy;
    for (const kind of w.kinds ?? []) {
      kinds[kind] ??= { workers: 0, slots: 0, used: 0 };
      kinds[kind].workers += 1;
      kinds[kind].slots += total;
      kinds[kind].used += busy;
    }
    for (const [pool, n] of Object.entries(w.slots ?? {})) {
      pools[pool] ??= { workers: 0, slots: 0 };
      pools[pool].workers += 1;
      pools[pool].slots += n;
    }
  }
  return { nodes: hosts.size, workers: workers.length, slots, used, kinds, pools };
}

function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return url ?? '?';
  }
}

function cell(text, cls = '') {
  const td = document.createElement('td');
  td.textContent = text ?? '';
  if (cls) td.className = cls;
  return td;
}

function row(...cells) {
  const tr = document.createElement('tr');
  tr.append(...cells);
  return tr;
}

function render(workers, jobs) {
  const s = summarise(workers);
  const running = jobs.filter(j => j.state === 'running' || j.state === 'assigned');
  const queued = jobs.filter(j => j.state === 'queued');

  $('s-nodes').textContent = s.nodes;
  $('s-workers').textContent = s.workers;
  $('s-slots').textContent = `${s.used} / ${s.slots}`;
  $('s-running').textContent = running.length;
  $('s-queued').textContent = queued.length;

  const kindRows = Object.entries(s.kinds).sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, v]) => row(cell(kind), cell(v.workers), cell(v.slots), cell(v.used)));
  $('kinds').replaceChildren(...(kindRows.length ? kindRows : [row(cell('no workers registered', 'muted'))]));
  $('pools').textContent = Object.keys(s.pools).length
    ? `Pools: ${Object.entries(s.pools).map(([name, v]) => `${name} (${v.slots} slots on ${v.workers} ${v.workers === 1 ? 'worker' : 'workers'})`).join(', ')}`
    : '';

  const jobRows = running.map(j => row(
    cell(j.id),
    cell(j.kind),
    cell(j.type),
    cell(j.class),
    cell(j.workerId),
    cell(j.state),
    cell(typeof j.progress?.pct === 'number' ? `${Math.round(j.progress.pct)} %` : '–'),
  ));
  $('running').replaceChildren(...jobRows);
  $('empty').hidden = running.length > 0;
  $('updated').textContent = new Date().toLocaleTimeString();
}

/** The tunnel enrolments, or an error. Kept apart from the dashboard data so a 403 here does not hide the rest. */
async function fetchTunnels() {
  try {
    const body = await get('/v1/tunnels');
    if (body === null) return { unauthorised: true };
    return { tunnels: body.tunnels ?? [] };
  } catch (err) {
    return { error: err.status === 403
      ? 'This client may not manage worker tunnels. Log in with a client that has the admin scope.'
      : `Could not load worker tunnels (${err.message}).` };
  }
}

/** Two clicks to revoke: the first turns the button into a confirmation, so a stray click does nothing. */
const pendingRevoke = new Set();

function tunnelRow(t) {
  const d = describeTunnel(t);
  const actions = document.createElement('td');
  if (d.revocable) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'danger';
    button.dataset.id = d.id;
    button.textContent = pendingRevoke.has(d.id) ? 'Confirm revoke' : 'Revoke';
    actions.append(button);
  }
  return row(cell(d.id), cell(d.port), cell(d.status, `status-${d.status}`), cell(d.keyExpires), cell(d.fingerprint), actions);
}

function renderTunnels(result) {
  $('tunnels-notice').hidden = !result.error;
  $('tunnels-notice').textContent = result.error ?? '';
  if (result.error) {
    $('tunnels').replaceChildren();
    $('tunnels-empty').hidden = true;
    return;
  }
  const rows = result.tunnels.map(tunnelRow);
  $('tunnels').replaceChildren(...rows);
  $('tunnels-empty').hidden = rows.length > 0;
}

async function poll() {
  try {
    const [workersBody, jobsBody] = await Promise.all([get('/v1/workers'), get('/v1/jobs')]);
    if (!workersBody || !jobsBody) return logout('Your session ended. Log in again.');
    $('notice').hidden = true;
    render(workersBody.workers ?? [], jobsBody.jobs ?? []);
  } catch (err) {
    $('notice').hidden = false;
    $('notice').textContent = err.status === 403
      ? 'This client may not read the worker list. Log in with a client that has the admin scope.'
      : `Could not reach the orchestrator (${err.message}). Retrying.`;
  }
  const tunnels = await fetchTunnels();
  if (tunnels.unauthorised) return logout('Your session ended. Log in again.');
  renderTunnels(tunnels);
  timer = setTimeout(poll, POLL_MS);
}

/** POST the revoke for one enrolment. The orchestrator also drops the worker from the pool. */
async function revokeTunnel(id) {
  const res = await fetch(api(`/v1/tunnels/${encodeURIComponent(id)}/revoke`), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 401) return logout('Your session ended. Log in again.');
  pendingRevoke.delete(id);
  if (!res.ok) {
    $('tunnels-notice').hidden = false;
    $('tunnels-notice').textContent = `Could not revoke ${id} (HTTP ${res.status}).`;
    return;
  }
  // poll() schedules the next tick itself; clear the pending one so the page never runs two polling loops.
  clearTimeout(timer);
  await poll();
}

$('tunnels').addEventListener('click', event => {
  const button = event.target.closest('button[data-id]');
  if (!button) return;
  const id = button.dataset.id;
  if (pendingRevoke.has(id)) {
    revokeTunnel(id);
  } else {
    pendingRevoke.add(id);
    button.textContent = 'Confirm revoke';
  }
});

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('login-error').textContent = '';
  // Keep the element: event.currentTarget is cleared once the handler yields at the await.
  const formEl = event.currentTarget;
  const form = new FormData(formEl);
  try {
    await login(form);
    formEl.reset();
    enterDashboard();
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});

$('logout').addEventListener('click', () => logout());

function enterDashboard() {
  show('dashboard');
  clearTimeout(timer);
  poll();
}

// After an OIDC login the orchestrator redirects here with the token (or an error) in the URL fragment.
// The fragment is removed at once, so the token is not left in the address bar or history.
const fragment = new URLSearchParams(location.hash.slice(1));
if (fragment.get('token')) {
  writeToken(fragment.get('token'));
  history.replaceState(null, '', location.pathname + location.search);
} else if (fragment.get('oidc_error')) {
  $('login-error').textContent = `SSO login failed (${fragment.get('oidc_error')}).`;
  history.replaceState(null, '', location.pathname + location.search);
}

// The SSO button shows only when the orchestrator has OIDC login configured.
fetch(api('/v1/auth/methods'))
  .then(res => (res.ok ? res.json() : {}))
  .then(methods => {
    if (methods.oidc) {
      $('sso-login').href = api('/v1/auth/oidc/login');
      $('sso-login').hidden = false;
    }
  })
  .catch(() => {});

show(token ? 'dashboard' : 'login');
if (token) poll();
