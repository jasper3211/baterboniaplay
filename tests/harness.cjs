// Shared test harness: serves the app over http with test config, a fake Drive, fake LRCLIB, and device helpers.
const path = require('path');
const fs = require('fs');
const http = require('http');
const { chromium } = require('@playwright/test');
const { createFakeDrive, gisMock } = require('./fake-drive.cjs');

const APP = path.join(__dirname, '..', 'app');
const HERE = __dirname;
const AUDIO = path.join(HERE, 'audio');
const SHOTS = path.join(HERE, 'shots');
const PROFILES = path.join(require('os').tmpdir(), 'bbp-test-profiles');
const API_KEY = 'test-api-key';

function createHarness(port, { playlistServer = '' } = {}) {
  const origin = `http://localhost:${port}`;
  const drive = createFakeDrive({ origin, apiKey: API_KEY });
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
  const server = http.createServer((rq, rs) => {
    const file = path.join(APP, rq.url === '/' ? 'index.html' : decodeURIComponent(rq.url.split('?')[0]));
    if (!file.startsWith(APP) || !fs.existsSync(file)) { rs.writeHead(404); return rs.end(); }
    let body = fs.readFileSync(file);
    if (file.endsWith('index.html')) {
      body = Buffer.from(body.toString()
        .replace(/name="google-client-id" content="[^"]*"/, 'name="google-client-id" content="test-client"')
        .replace(/name="drive-public-folder" content="[^"]*"/, `name="drive-public-folder" content="${drive.state.publicFolder}"`)
        .replace(/name="google-api-key" content="[^"]*"/, `name="google-api-key" content="${drive.state.publicFolder ? API_KEY : ''}"`)
        .replace(/name="playlist-edit-server" content="[^"]*"/, `name="playlist-edit-server" content="${drive.state.publicFolder && playlistServer ? playlistServer : ''}"`));
    }
    rs.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    rs.end(body);
  });

  const results = [];
  const errors = [];
  const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };

  async function device(name, account, { viewport = { width: 1440, height: 900 }, lrclib, extraRoutes } = {}) {
    const dir = path.join(PROFILES, `${port}-${name}`);
    fs.rmSync(dir, { recursive: true, force: true });
    const ctx = await chromium.launchPersistentContext(dir, { headless: true, viewport });
    await ctx.route('https://accounts.google.com/gsi/client', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: gisMock(account) }));
    await ctx.route('https://www.googleapis.com/**', drive.handle);
    await ctx.route('https://lrclib.net/**', lrclib || ((r) => r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: '[]' })));
    if (extraRoutes) for (const [pattern, handler] of extraRoutes) await ctx.route(pattern, handler);
    const page = ctx.pages()[0] || (await ctx.newPage());
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    return { ctx, page };
  }
  const open = async (page) => {
    await page.goto(`${origin}/index.html`);
    await page.waitForSelector('#loading-state[hidden]', { state: 'attached', timeout: 20000 });
  };
  async function addSongs(page, names) {
    await page.click('.topbar [data-action="open-add"]');
    await page.setInputFiles('#file-input', names.map((n) => path.join(AUDIO, n)));
    await page.waitForFunction(() => !document.getElementById('add-dialog').open, null, { timeout: 20000 });
  }
  async function connectOwner(page) {
    await page.click('#sync-btn');
    await page.click('[data-drive="connect"]');
    await page.waitForFunction(() => document.getElementById('sync-btn').dataset.state === 'synced', null, { timeout: 30000 });
    await page.keyboard.press('Escape');
  }
  const shareLibrary = () => { drive.state.publicFolder = [...drive.files.values()].find((f) => f.name === 'BaterboniaPlay').id; };
  const start = () => new Promise((r) => server.listen(port, r));
  function finish(devices) {
    return Promise.all(devices.map((d) => d.ctx.close())).then(() => {
      server.close();
      console.log('\nJS errors:', errors.length ? errors : 'none');
      const failed = results.filter((x) => !x).length;
      console.log(`\n${results.length - failed}/${results.length} checks passed`);
      process.exit(failed || errors.length ? 1 : 0);
    });
  }
  return { origin, drive, check, sleep, until, device, open, addSongs, connectOwner, shareLibrary, start, finish, server, SHOTS, AUDIO };
}

module.exports = { createHarness };
