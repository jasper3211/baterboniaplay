// Runs the real Cloudflare Worker (../worker/worker.js) inside the test, with its Google calls
// answered by the fake Drive and a fake token endpoint.
const WORKER_URL = require('url').pathToFileURL(require('path').join(__dirname, '..', 'worker', 'worker.js')).href;
async function viaRoute(handle, url, init = {}) {
  const headers = {};
  new Headers(init.headers || {}).forEach((v, k) => { headers[k] = v; });
  let body = null;
  if (init.body != null) {
    body = typeof init.body === 'string' ? Buffer.from(init.body)
      : init.body instanceof URLSearchParams ? Buffer.from(init.body.toString())
      : Buffer.from(await new Response(init.body).arrayBuffer());
  }
  return new Promise((resolve) => {
    handle({
      request: () => ({ url: () => url, method: () => init.method || 'GET', headers: () => headers, postData: () => body && body.toString('utf8'), postDataBuffer: () => body }),
      fulfill: ({ status = 200, headers: h = {}, body: b = '' }) => resolve(new Response(status === 204 ? null : b, { status, headers: h })),
      abort: () => resolve(Response.error()),
    });
  });
}

/** A real RSA key pair, shaped like a downloaded service-account key file. */
const { privateKey, publicKey } = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccountJson = JSON.stringify({
  type: 'service_account',
  client_email: 'noctune-playlists@test-project.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  token_uri: 'https://oauth2.googleapis.com/token',
});

async function createWorkerBridge(drive, env) {
  const worker = (await import(WORKER_URL)).default;
  const stats = { tokenRefreshes: 0, requests: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url === 'https://oauth2.googleapis.com/token') {
      // Behave like Google: accept only a JWT signed by the service account's private key.
      const form = new URLSearchParams(init.body.toString());
      stats.tokenRefreshes++;
      const [head, claims, sig] = (form.get('assertion') || '').split('.');
      const account = JSON.parse(env.SERVICE_ACCOUNT_JSON);
      const decode = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
      let ok = false;
      try {
        const c = decode(claims);
        ok = form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer'
          && decode(head).alg === 'RS256'
          && c.iss === account.client_email && c.aud === 'https://oauth2.googleapis.com/token' && c.exp > Date.now() / 1000
          && require('crypto').verify('RSA-SHA256', Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(sig, 'base64url'));
      } catch { ok = false; }
      stats.tokenOk = ok;
      return new Response(JSON.stringify(ok ? { access_token: 'tok-owner-service-account', expires_in: 3600 } : { error: 'invalid_grant' }), { status: ok ? 200 : 400 });
    }
    if (url.startsWith('https://www.googleapis.com/')) return viaRoute(drive.handle, url, init);
    return realFetch(input, init);
  };
  // Direct calls from the test (e.g. to probe the server's safety rules).
  const call = (path, body, { origin = env.ALLOWED_ORIGINS, ip = '1.2.3.4' } = {}) =>
    worker.fetch(new Request(`https://noctune-server.test${path}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(body) }), env);
  // Playwright route: the browser's requests to the server URL are answered by the worker.
  const route = async (r) => {
    const req = r.request();
    stats.requests++;
    if (stats.delayMs && req.method() === 'POST') await new Promise((res) => setTimeout(res, stats.delayMs)); // simulate slow Google
    const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(req.method());
    if (hasBody) stats.lastBody = JSON.parse(req.postData() || '{}');
    const res = await worker.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(), body: hasBody ? req.postDataBuffer() : undefined }), env);
    const headers = {};
    res.headers.forEach((v, k) => { headers[k] = v; });
    await r.fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) });
  };
  return { call, route, stats };
}
module.exports = { createWorkerBridge, serviceAccountJson, WORKER_URL };
