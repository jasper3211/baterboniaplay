// In-memory Google Drive (+ Google sign-in mock) for BaterboniaPlay browser tests.
// Owner tokens start "tok-owner", anyone else gets "tok-other"; listeners read with ?key=.
const FOLDER = 'application/vnd.google-apps.folder';

function filterByQuery(list, q) {
  const parent = /'([^']+)' in parents/.exec(q);
  const name = /name='([^']+)'/.exec(q);
  const mime = /mimeType='([^']+)'/.exec(q);
  return list.filter((f) => {
    if (parent) {
      if (parent[1] === 'root') { if (f.parents && f.parents.length) return false; }
      else if (!(f.parents || []).includes(parent[1])) return false;
    }
    if (name && f.name !== name[1]) return false;
    if (mime && f.mimeType !== mime[1]) return false;
    return true;
  });
}

function parseMultipart(buffer, contentType) {
  const boundary = /boundary=([^;]+)/.exec(contentType)[1];
  const parts = buffer.toString('latin1').split(`--${boundary}`).slice(1, -1);
  const content = (part) => part.slice(part.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
  return { metadata: JSON.parse(Buffer.from(content(parts[0]), 'latin1').toString('utf8')), data: Buffer.from(content(parts[1]), 'latin1') };
}

function createFakeDrive({ origin, apiKey }) {
  const files = new Map();
  const sessions = new Map();
  const state = { publicFolder: '', nextId: 1 };
  const cors = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,OPTIONS', 'Access-Control-Expose-Headers': 'Location' };
  const json = (route, body, status = 200, extra = {}) => route.fulfill({ status, headers: { ...cors, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body) });
  const isPublic = (f) => {
    for (let cur = f, depth = 0; cur && depth < 10; depth++) {
      if (cur.id === state.publicFolder) return true;
      cur = cur.parents && cur.parents[0] ? files.get(cur.parents[0]) : null;
    }
    return false;
  };
  const view = (f, viaKey) => ({ id: f.id, name: f.name, mimeType: f.mimeType, size: f.size != null ? String(f.size) : undefined, createdTime: f.createdTime, properties: f.properties, ...(viaKey ? {} : { appProperties: f.appProperties }) });
  const create = (meta, data) => {
    const f = { ...meta, id: `f${state.nextId++}`, createdTime: new Date().toISOString(), trashed: false };
    if (data) { f.data = data; f.size = data.length; }
    files.set(f.id, f);
    return f;
  };

  async function handle(route) {
    const r = route.request();
    const url = new URL(r.url());
    const method = r.method();
    const p = url.pathname;
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const auth = r.headers()['authorization'] || '';
    const viaKey = url.searchParams.get('key') === apiKey && !auth;
    const owner = /^Bearer tok-owner/.test(auth);
    if (!p.startsWith('/upload/session/') && !viaKey && !/^Bearer tok-/.test(auth)) return json(route, { error: { message: 'unauthenticated' } }, 401);
    if (viaKey && method !== 'GET') return json(route, { error: { message: 'key cannot write' } }, 403);

    if (p === '/drive/v3/about') return json(route, { user: { emailAddress: owner ? 'owner@example.com' : 'friend@example.com' } });
    if (p === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      let list = [...files.values()].filter((f) => !f.trashed);
      if (q.includes('appProperties has')) {
        if (viaKey) return json(route, { error: { message: 'not allowed' } }, 403);
        list = owner ? list.filter((f) => f.mimeType === FOLDER && f.appProperties && f.appProperties.baterbonia === 'library') : [];
      } else {
        list = filterByQuery(list, q);
        if (viaKey) list = list.filter(isPublic);
      }
      return json(route, { files: list.map((f) => view(f, viaKey)) });
    }
    if (p === '/drive/v3/files' && method === 'POST') return json(route, { id: create(JSON.parse(r.postData())).id });
    if (p === '/upload/drive/v3/files' && url.searchParams.get('uploadType') === 'multipart') {
      const { metadata, data } = parseMultipart(r.postDataBuffer(), r.headers()['content-type']);
      return json(route, { id: create(metadata, data).id });
    }
    if (p === '/upload/drive/v3/files') {
      const sid = `s${state.nextId++}`;
      sessions.set(sid, JSON.parse(r.postData()));
      return json(route, {}, 200, { Location: `https://www.googleapis.com/upload/session/${sid}` });
    }
    if (p.startsWith('/upload/session/')) return json(route, { id: create(sessions.get(p.split('/').pop()), r.postDataBuffer()).id });
    const media = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(p);
    if (media && method === 'PATCH') {
      const f = files.get(media[1]);
      f.data = r.postDataBuffer();
      f.size = f.data.length;
      return json(route, { id: f.id });
    }
    const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
    if (one) {
      const f = files.get(one[1]);
      if (!f || (f.trashed && method === 'GET') || (viaKey && !isPublic(f))) return json(route, { error: { message: 'not found' } }, 404);
      if (method === 'GET' && url.searchParams.get('alt') === 'media') return route.fulfill({ status: 200, headers: { ...cors, 'Content-Type': f.mimeType }, body: f.data });
      if (method === 'PATCH') {
        const body = JSON.parse(r.postData());
        if (body.properties) {
          f.properties = { ...(f.properties || {}) };
          for (const [k, v] of Object.entries(body.properties)) { if (v === null) delete f.properties[k]; else f.properties[k] = String(v); }
        }
        if ('trashed' in body) f.trashed = body.trashed;
        return json(route, { id: f.id });
      }
    }
    return json(route, { error: { message: `unhandled ${method} ${p}` } }, 500);
  }
  return { files, state, handle };
}

/** Google sign-in mock. Counts popups in window.__tokenRequests. */
const gisMock = (account) => `
window.google = { accounts: { oauth2: {
  initTokenClient(cfg) { return { requestAccessToken() {
    window.__tokenRequests = (window.__tokenRequests || 0) + 1;
    setTimeout(() => cfg.callback({ access_token: 'tok-${account}-' + Math.random().toString(36).slice(2), expires_in: 3600, scope: cfg.scope }), 30);
  } }; },
  hasGrantedAllScopes() { return true; },
  revoke(t, cb) { cb && cb(); },
} } };`;

module.exports = { createFakeDrive, gisMock, FOLDER };
