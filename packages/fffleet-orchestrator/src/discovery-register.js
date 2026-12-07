// Optional self-registration in a service discovery catalogue (PUT <base>/api/v1/discovery/services/<id>), refreshed
// on a timer. It authenticates with the OIDC client's own credentials (HTTP Basic), so no extra secret is needed.
// Off unless configured. Nothing here names a particular catalogue: base URL and metadata are configuration.

const SERVICE_ID = /^[a-z0-9_-]{1,64}$/;
const DEFAULT_REFRESH_MS = 30 * 60 * 1000;

/**
 * @param {object} opts
 * @param {string} opts.baseUrl            Catalogue origin or base, e.g. https://id.example (the path /api/v1/discovery/services/<id> is appended).
 * @param {string} opts.clientId
 * @param {string} opts.clientSecret
 * @param {string} opts.serviceId          Catalogue id of this orchestrator, [a-z0-9_-].
 * @param {string} opts.name
 * @param {string} opts.type               Lowercase type, e.g. "transcoder".
 * @param {string} opts.venue              Lowercase venue, e.g. "parish-wide".
 * @param {string} opts.endpointUrl        Public URL of this orchestrator's API.
 * @param {string[]} [opts.capabilities]
 * @param {object} [opts.metadata]
 * @param {number} [opts.refreshMs]
 * @param {typeof globalThis.fetch} [opts.fetch]
 * @param {(msg: string) => void} [opts.log]
 */
export function createDiscoveryRegistration({
  baseUrl, clientId, clientSecret, serviceId, name, type, venue, endpointUrl,
  capabilities = ['job_submit'], metadata = {}, refreshMs = DEFAULT_REFRESH_MS,
  fetch: f = globalThis.fetch, log = () => {},
}) {
  if (!baseUrl || !clientId || !clientSecret || !endpointUrl) throw new Error('discovery registration needs baseUrl, clientId, clientSecret and endpointUrl');
  if (!SERVICE_ID.test(serviceId ?? '')) throw new Error('discovery service id must match [a-z0-9_-]{1,64}');
  if (!name || name.length > 100) throw new Error('discovery service name must be 1-100 characters');
  if (!/^[a-z0-9_-]{1,32}$/.test(type ?? '') || !/^[a-z0-9_-]{1,32}$/.test(venue ?? '')) throw new Error('discovery type and venue must match [a-z0-9_-]{1,32}');
  const url = `${baseUrl.replace(/\/+$/, '')}/api/v1/discovery/services/${encodeURIComponent(serviceId)}`;
  const auth = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
  const body = JSON.stringify({
    name, type, venue, endpoint_url: endpointUrl,
    auth: { type: 'oidc', client_id: clientId },
    capabilities,
    metadata,
  });
  let timer = null;

  /** One registration. Returns true when the catalogue accepted it. Never throws: a catalogue outage must not stop the orchestrator. */
  async function register() {
    try {
      const res = await f(url, { method: 'PUT', body, headers: { authorization: auth, 'content-type': 'application/json', accept: 'application/json' } });
      if (res.ok) return true;
      const text = (await res.text().catch(() => '')).slice(0, 200);
      log(`discovery registration of "${serviceId}" refused: HTTP ${res.status} ${text}`);
      return false;
    } catch (err) {
      log(`discovery registration of "${serviceId}" failed: ${err.message}`);
      return false;
    }
  }

  return {
    register,
    start() {
      register();
      timer = setInterval(register, refreshMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}
