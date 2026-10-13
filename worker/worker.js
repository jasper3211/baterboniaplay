// Noctune Playlist Server — a Cloudflare Worker that lets friends add/remove songs in PUBLIC playlists.
//
// It can do exactly one thing: change the song list of an existing public playlist, after checking the
// edit code. It never deletes songs, never touches private playlists, and only answers your website.
//
// It signs in as a Google *service account* (a robot account) that you share ONLY the "Playlists"
// folder with — so even this server can't see or touch your songs.
//
// Settings (Cloudflare → Worker → Settings → Variables and Secrets):
//   SERVICE_ACCOUNT_JSON  the service account's key file contents      (Secret)
//   EDIT_CODE             the code you give friends                     (Secret)
//   PLAYLISTS_FOLDER_ID   (optional) ID of the "Playlists" folder inside your BaterboniaPlay folder
//   ALLOWED_ORIGINS       https://baterboniaplay.netlify.app

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const MAX_IDS_PER_REQUEST = 50;
const MAX_SONGS_PER_PLAYLIST = 5000;
const MAX_FAILED_CODES = 10;              // per visitor, per window
const FAILED_CODE_WINDOW_MS = 15 * 60 * 1000;

// Kept between requests while this server instance is warm.
let cachedToken = null;   // { value, expiresAt }
let cachedFileId = null;
const failedCodes = new Map(); // ip -> { count, resetAt }

export default {
  async fetch(request, env) {
    // Forgiving about pasted values: "https://site.app/ " and "https://site.app" are the same origin.
    const origins = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean);
    const origin = (request.headers.get('Origin') || '').toLowerCase();
    const cors = {
      'Access-Control-Allow-Origin': origins.includes(origin) ? origin : origins[0] || '',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    // Opening the server address in a browser shows which settings are missing (names only, never values).
    if (request.method === 'GET') {
      const problems = configProblems(env);
      return reply({ service: 'Noctune Playlist Server', ready: problems.length === 0, problems });
    }
    if (request.method !== 'POST') return reply({ error: 'method' }, 405);
    if (!origins.includes(origin)) return reply({ error: 'origin' }, 403);

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const record = failedCodes.get(ip);
    if (record && record.resetAt > Date.now() && record.count >= MAX_FAILED_CODES) return reply({ error: 'too-many-attempts' }, 429);

    let body;
    try {
      body = await request.json();
    } catch {
      return reply({ error: 'bad-request' }, 400);
    }
    if (!(await codeMatches(body.code, env.EDIT_CODE))) {
      const current = record && record.resetAt > Date.now() ? record : { count: 0, resetAt: Date.now() + FAILED_CODE_WINDOW_MS };
      current.count++;
      failedCodes.set(ip, current);
      return reply({ error: 'code' }, 401);
    }

    const path = new URL(request.url).pathname;
    if (path === '/verify') return reply({ ok: true });
    if (path !== '/edit') return reply({ error: 'not-found' }, 404);

    const { playlistId, op, trackIds } = body;
    const validId = (s) => typeof s === 'string' && s.length > 0 && s.length <= 64;
    if (!validId(playlistId) || !['add', 'remove'].includes(op) || !Array.isArray(trackIds)
      || !trackIds.length || trackIds.length > MAX_IDS_PER_REQUEST || !trackIds.every(validId)) {
      return reply({ error: 'bad-request' }, 400);
    }

    try {
      const token = await accessToken(env);
      // The app tells us which file it reads playlists from; that skips one Google lookup. Anything that
      // isn't a readable playlists file falls back to the normal search (the robot only sees what you shared).
      let fileId = validId(body.fileId) ? body.fileId : null;
      let doc = fileId ? await readPlaylistsDoc(token, fileId) : null;
      if (!doc) {
        fileId = await publicPlaylistsFile(token, env.PLAYLISTS_FOLDER_ID);
        if (!fileId) return reply({ error: 'no-public-playlists', detail: 'Share the Playlists folder with the robot account (Editor).' }, 404);
        doc = await (await drive(token, `${DRIVE_API}/files/${fileId}?alt=media`)).json();
      }
      const playlist = (doc.playlists || []).find((p) => p.id === playlistId && p.visibility === 'public');
      if (!playlist) return reply({ error: 'playlist-not-found' }, 404);

      if (op === 'add') {
        for (const id of trackIds) if (!playlist.trackIds.includes(id)) playlist.trackIds.push(id);
        if (playlist.trackIds.length > MAX_SONGS_PER_PLAYLIST) return reply({ error: 'playlist-full' }, 400);
      } else {
        playlist.trackIds = playlist.trackIds.filter((id) => !trackIds.includes(id));
      }
      doc.updatedAt = Date.now();
      await drive(token, `${DRIVE_UPLOAD_API}/files/${fileId}?uploadType=media&fields=id`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(doc),
      });
      return reply({ ok: true, doc });
    } catch (error) {
      console.error(error);
      // Only code holders get here; the detail names the failing step and Google's reason (never secrets).
      return reply({ error: 'server', step: error.step || 'unknown', detail: String(error.message || error).slice(0, 300) }, 502);
    }
  },
};

/** Settings that are missing or malformed, by name only. */
function configProblems(env) {
  const problems = [];
  for (const name of ['SERVICE_ACCOUNT_JSON', 'EDIT_CODE', 'ALLOWED_ORIGINS']) {
    if (!String(env[name] || '').trim()) problems.push(`${name} is missing`);
  }
  if (env.SERVICE_ACCOUNT_JSON) {
    try {
      const account = JSON.parse(env.SERVICE_ACCOUNT_JSON);
      if (!account.client_email || !account.private_key) problems.push('SERVICE_ACCOUNT_JSON is not a service account key file');
    } catch {
      problems.push('SERVICE_ACCOUNT_JSON is not valid JSON (paste the whole key file)');
    }
  }
  if (env.EDIT_CODE && String(env.EDIT_CODE).trim().length < 8) problems.push('EDIT_CODE is too short (use 10+ characters)');
  return problems;
}

/** Compare codes without leaking how many characters matched (via fixed-length hashes). */
async function codeMatches(given, expected) {
  if (typeof given !== 'string' || !expected) return false;
  const hash = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([hash(given), hash(String(expected))]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const base64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const base64urlText = (text) => base64url(new TextEncoder().encode(text));

/** Sign in as the service account: a signed JWT exchanged for a 1-hour access token (Google's standard flow). */
async function accessToken(env) {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60000) return cachedToken.value;
  let account;
  try {
    account = JSON.parse(env.SERVICE_ACCOUNT_JSON);
  } catch {
    throw Object.assign(new Error('SERVICE_ACCOUNT_JSON is not valid JSON'), { step: 'read-key' });
  }
  const tokenUri = account.token_uri || 'https://oauth2.googleapis.com/token';
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64urlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64urlText(JSON.stringify({
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/drive', // limited in practice to what you share with it: the Playlists folder
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  }))}`;
  const pem = account.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  let key;
  try {
    key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  } catch (error) {
    throw Object.assign(new Error(`private_key could not be read: ${error.message}`), { step: 'read-key' });
  }
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const response = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${base64url(signature)}` }),
  });
  if (!response.ok) {
    const reason = await response.text().catch(() => '');
    throw Object.assign(new Error(`Google sign-in ${response.status}: ${reason}`), { step: 'google-sign-in' });
  }
  const data = await response.json();
  cachedToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 };
  return cachedToken.value;
}

async function drive(token, url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    const reason = await response.text().catch(() => '');
    throw Object.assign(new Error(`Drive ${response.status}: ${reason}`), { step: 'drive' });
  }
  return response;
}

/** A playlists document from this file, or null if it isn't one (or can't be read). */
async function readPlaylistsDoc(token, fileId) {
  try {
    const doc = await (await drive(token, `${DRIVE_API}/files/${fileId}?alt=media`)).json();
    return doc && Array.isArray(doc.playlists) ? doc : null;
  } catch {
    return null;
  }
}

async function findId(token, q) {
  const params = new URLSearchParams({ q, fields: 'files(id)', orderBy: 'createdTime', pageSize: '5', spaces: 'drive' });
  const body = await (await drive(token, `${DRIVE_API}/files?${params}`)).json();
  return (body.files && body.files[0] && body.files[0].id) || null;
}

/**
 * The app keeps public playlists in <library>/Playlists/public-playlists.json. The robot only sees what
 * you shared with it, so the file can always be found by name; PLAYLISTS_FOLDER_ID just narrows the search
 * (and is cleaned up if a link or stray spaces were pasted).
 */
async function publicPlaylistsFile(token, playlistsFolderId) {
  if (cachedFileId) return cachedFileId;
  const folderId = (String(playlistsFolderId || '').match(/[-\w]{20,}/) || [''])[0];
  if (folderId) {
    try {
      cachedFileId = await findId(token, `'${folderId}' in parents and name='public-playlists.json' and trashed=false`);
    } catch (error) {
      if (error.step !== 'drive') throw error; // bad folder ID: fall back to searching by name
    }
  }
  if (!cachedFileId) cachedFileId = await findId(token, `name='public-playlists.json' and trashed=false`);
  return cachedFileId;
}
