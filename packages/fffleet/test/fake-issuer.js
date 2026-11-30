// A fake OIDC issuer for tests: RS256 keys, a JWK Set, and a client-credentials token endpoint.
import { createServer } from 'node:http';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';

const b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

export function makeKeys(kid = 'k1') {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, publicKey, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

/** Signs a JWT. `alg` RS256 by default; 'none' and 'HS256' (keyed with `secret`) are for attack tests. */
export function signJwt(claims, { keys, alg = 'RS256', secret = '' } = {}) {
  const header = b64({ alg, typ: 'JWT', kid: keys?.kid ?? 'k1' });
  const payload = b64(claims);
  const data = `${header}.${payload}`;
  if (alg === 'none') return `${data}.`;
  if (alg === 'HS256') return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
  return `${data}.${sign('sha256', Buffer.from(data), keys.privateKey).toString('base64url')}`;
}

/**
 * @param {{ clients: Record<string, { secret: string, scopes: string[], resources: string[] }> }} opts
 * @returns {Promise<{ url: string, issuer: string, jwksUrl: string, tokenUrl: string, keys: ReturnType<typeof makeKeys>, tokenRequests: object[], mint(claims: object): string, close(): Promise<void> }>}
 */
export async function startIssuer({ clients = {}, ttl = 600 } = {}) {
  const keys = makeKeys();
  const tokenRequests = [];
  let issuer = '';
  const mint = ({ sub, aud, scope, exp, iss, nbf, ...rest }) => {
    const iat = Math.floor(Date.now() / 1000);
    return signJwt({ iss: iss ?? issuer, sub, aud, scope, iat, exp: exp ?? iat + ttl, ...(nbf ? { nbf } : {}), ...rest }, { keys });
  };
  const server = createServer(async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/jwks') return json(200, { keys: [keys.jwk] });
    if (req.url === '/token' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const p = Object.fromEntries(new URLSearchParams(raw));
      tokenRequests.push(p);
      const c = clients[p.client_id];
      if (p.grant_type !== 'client_credentials' || !c || c.secret !== p.client_secret) return json(401, { error: 'invalid_client' });
      const resource = p.resource ?? c.resources[0];
      if (!c.resources.includes(resource)) return json(400, { error: 'invalid_target' });
      const wanted = (p.scope ?? c.scopes.join(' ')).split(' ').filter(Boolean);
      if (!wanted.every(s => c.scopes.includes(s))) return json(400, { error: 'invalid_scope' });
      return json(200, { access_token: mint({ sub: p.client_id, aud: resource, scope: wanted.join(' ') }), token_type: 'Bearer', expires_in: ttl, scope: wanted.join(' ') });
    }
    return json(404, {});
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  issuer = url;
  return { url, issuer, jwksUrl: `${url}/jwks`, tokenUrl: `${url}/token`, keys, tokenRequests, mint, close: () => new Promise(r => server.close(r)) };
}
