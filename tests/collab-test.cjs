// Friends add/remove songs in PUBLIC playlists through the Cloudflare Worker, using an edit code.
const { createHarness } = require('./harness.cjs');
const { createWorkerBridge, serviceAccountJson, WORKER_URL } = require('./worker-bridge.cjs');
const SERVER = 'https://noctune-server.test';
const h = createHarness(8773, { playlistServer: SERVER });
const { drive, check, sleep, until, device, open, addSongs, connectOwner, shareLibrary } = h;

const publicDoc = () => {
  const f = [...drive.files.values()].find((x) => x.name === 'public-playlists.json' && !x.trashed);
  return f ? JSON.parse(f.data.toString('utf8')) : { playlists: [] };
};
const roadTrip = () => publicDoc().playlists.find((p) => p.name === 'Road Trip') || { trackIds: [] };
const idOf = (fragment) => {
  const f = [...drive.files.values()].find((x) => x.name.includes(fragment) && x.properties);
  return f && f.properties.tid;
};
const cardSongs = async (page) => page.$$eval('#track-rows .track__title', (n) => n.map((x) => x.textContent));

(async () => {
  await h.start();
  const env = {
    SERVICE_ACCOUNT_JSON: serviceAccountJson,
    EDIT_CODE: 'test-edit-code-1', PLAYLISTS_FOLDER_ID: '', ALLOWED_ORIGINS: h.origin,
  };
  const bridge = await createWorkerBridge(drive, env);
  const routes = [[`${SERVER}/**`, bridge.route]];

  // Owner: library + one public and one private playlist.
  const O = await device('owner', 'owner', { extraRoutes: routes });
  await open(O.page);
  await addSongs(O.page, ['5 Seconds of Summer - Amnesia (Official Video).mp3', 'Rex Orange County - Sunflower (Official Audio).mp3', 'Mystery Track.mp3']);
  await connectOwner(O.page);
  shareLibrary();
  env.PLAYLISTS_FOLDER_ID = [...drive.files.values()].find((f) => f.name === 'Playlists').id;
  await open(O.page);
  await O.page.waitForFunction(() => document.getElementById('sync-btn').dataset.state === 'synced', null, { timeout: 30000 });
  for (const [name, vis] of [['Secret Mix', 'private'], ['Road Trip', 'public']]) {
    await O.page.click('[data-view-tab="playlists"]');
    await O.page.click('[data-action="new-playlist"]');
    await O.page.fill('#playlist-name', name);
    await O.page.click(`.choice__option:has(input[value="${vis}"])`);
    await O.page.click('#playlist-save');
    await sleep(300);
  }
  await O.page.click('[data-view-tab="songs"]');
  await sleep(200);
  await O.page.click('#track-rows .track:has-text("Amnesia") [data-row="menu"]');
  await O.page.click('#track-menu [data-cmd="add-to-playlist"]');
  await O.page.click('#atp-list .atp-item:has-text("Road Trip")');
  await O.page.keyboard.press('Escape');
  check('setup: Road Trip has Amnesia in Drive', await until(() => roadTrip().trackIds.length === 1));

  // Friend adds a song.
  const F = await device('friend', 'other', { viewport: { width: 390, height: 800 }, extraRoutes: routes });
  await open(F.page);
  await F.page.click('#track-rows .track:has-text("Sunflower") [data-row="menu"]');
  check('friend: "Add to Playlist…" offered', await F.page.isVisible('#track-menu [data-cmd="add-to-playlist"]'));
  await F.page.click('#track-menu [data-cmd="add-to-playlist"]');
  const options = await F.page.$$eval('#atp-list .atp-item', (n) => n.map((x) => x.textContent.replace(/\s+/g, ' ').trim()));
  check('friend sees only public playlists, no "New Playlist"', options.length === 1 && /Road Trip/.test(options[0]), options.join(' | '));
  await F.page.click('#atp-list .atp-item:has-text("Road Trip")');
  await F.page.waitForSelector('#collab-dialog[open]');
  check('friend is asked for the edit code', true);
  await F.page.fill('#collab-code', 'wrong-code');
  await F.page.click('#collab-submit');
  check('wrong code is refused', await until(async () => /didn't work/i.test(await F.page.textContent('#collab-error')), 5000));
  await F.page.fill('#collab-code', 'test-edit-code-1');
  await F.page.click('#collab-submit');
  check('friend add reaches Drive', await until(() => roadTrip().trackIds.includes(idOf('Sunflower'))), JSON.stringify(roadTrip().trackIds.length));
  check('server signs in with a valid service-account signature', bridge.stats.tokenOk === true);
  check('friend sees it ticked', await until(() => F.page.isVisible('#atp-list .atp-item[aria-pressed="true"]:has-text("Road Trip")'), 5000));
  await F.page.keyboard.press('Escape');

  // Friend removes a song from the playlist page — code remembered.
  await F.page.click('[data-view-tab="playlists"]');
  await F.page.click('.pl-card:has-text("Road Trip")');
  await sleep(300);
  await F.page.click('#track-rows .track:has-text("Amnesia") [data-row="menu"]');
  await F.page.click('#track-menu [data-cmd="remove-from-playlist"]');
  check('code remembered (no second prompt)', !(await F.page.isVisible('#collab-dialog[open]')));
  check('friend removal reaches Drive', await until(() => !roadTrip().trackIds.includes(idOf('Amnesia'))));
  check('friend\'s playlist page updates', await until(async () => JSON.stringify(await cardSongs(F.page)) === '["Rex Orange County - Sunflower (Official Audio)"]', 5000), (await cardSongs(F.page)).join(', '));

  // Owner's device still shows the old list; owner adds a song → friend's changes must survive.
  await O.page.click('#track-rows .track:has-text("Mystery") [data-row="menu"]');
  await O.page.click('#track-menu [data-cmd="add-to-playlist"]');
  await O.page.click('#atp-list .atp-item:has-text("Road Trip")');
  await O.page.keyboard.press('Escape');
  const merged = () => roadTrip().trackIds;
  check('owner edit merges with friends\' edits (nothing lost)', await until(() => merged().includes(idOf('Mystery')) && merged().includes(idOf('Sunflower')) && !merged().includes(idOf('Amnesia'))),
    JSON.stringify(merged().map((id) => [...drive.files.values()].find((f) => f.properties && f.properties.tid === id).name.slice(0, 12))));
  await open(O.page);
  await O.page.waitForFunction(() => document.getElementById('sync-btn').dataset.state === 'synced', null, { timeout: 30000 });
  await O.page.click('[data-view-tab="playlists"]');
  await O.page.click('.pl-card:has-text("Road Trip")');
  await sleep(300);
  check('owner sees friends\' changes after sync', JSON.stringify((await cardSongs(O.page)).sort()) === JSON.stringify(['Mystery Track', 'Rex Orange County - Sunflower (Official Audio)']), (await cardSongs(O.page)).join(', '));

  // Feels instant even when Google is slow; failures roll back.
  bridge.stats.delayMs = 2500;
  await F.page.click('[data-view-tab="songs"]');
  await sleep(200);
  await F.page.click('#track-rows .track:has-text("Mystery") [data-row="menu"]');
  await F.page.click('#track-menu [data-cmd="add-to-playlist"]');
  const t0 = Date.now();
  await F.page.click('#atp-list .atp-item:has-text("Road Trip")');
  await F.page.waitForSelector('#atp-list .atp-item[aria-pressed="true"]:has-text("Road Trip")', { timeout: 5000 });
  const tickMs = Date.now() - t0;
  check('instant: ✓ shows before the slow server answers', tickMs < 800, `${tickMs} ms (server takes 2500 ms)`);
  check('instant: confirmation toast shows right away', await F.page.isVisible('.toast:has-text("Added to")'));
  check('device tells the server which file to edit (skips a lookup)', /^f\d+$/.test((bridge.stats.lastBody || {}).fileId || ''), JSON.stringify((bridge.stats.lastBody || {}).fileId));
  await F.page.keyboard.press('Escape');
  // Server refuses (e.g. code changed): the change is undone and explained.
  env.EDIT_CODE = 'test-edit-code-2';
  await F.page.click('#track-rows .track:has-text("Amnesia") [data-row="menu"]');
  await F.page.click('#track-menu [data-cmd="add-to-playlist"]');
  await F.page.click('#atp-list .atp-item:has-text("Road Trip")');
  check('failure: change rolled back', await until(() => F.page.isVisible('#atp-list .atp-item[aria-pressed="false"]:has-text("Road Trip")'), 8000));
  check('failure: explained', await until(() => F.page.isVisible('.toast--error:has-text("edit code")'), 3000));
  env.EDIT_CODE = 'test-edit-code-1';
  bridge.stats.delayMs = 0;
  await F.page.keyboard.press('Escape');

  // Server safety rules (called directly).
  const privateId = JSON.parse([...drive.files.values()].find((x) => x.name === 'BaterboniaPlay private playlists.json').data.toString()).playlists[0].id;
  check('server: private playlists cannot be edited', (await bridge.call('/edit', { code: 'test-edit-code-1', playlistId: privateId, op: 'add', trackIds: [idOf('Amnesia')] })).status === 404);
  check('server: other websites refused', (await bridge.call('/edit', { code: 'test-edit-code-1', playlistId: 'x', op: 'add', trackIds: ['a'] }, { origin: 'https://evil.example' })).status === 403);
  check('server: missing code refused', (await bridge.call('/edit', { playlistId: 'x', op: 'add', trackIds: ['a'] }, { ip: '9.9.9.9' })).status === 401);
  check('server: bad requests refused', (await bridge.call('/edit', { code: 'test-edit-code-1', playlistId: 'x', op: 'delete-everything', trackIds: ['a'] })).status === 400);
  let last;
  for (let i = 0; i < 11; i++) last = (await bridge.call('/verify', { code: `guess-${i}` }, { ip: '5.5.5.5' })).status;
  check('server: guessing codes gets blocked', last === 429, `last status ${last}`);
  // A pasted folder *link* (or junk) in PLAYLISTS_FOLDER_ID must still work: fresh server instance, bad setting.
  const fresh = (await import(WORKER_URL + '?fresh=' + Date.now())).default;
  const badEnv = { ...env, PLAYLISTS_FOLDER_ID: ' "https://drive.google.com/drive/folders/not-a-real-folder-id-123456" ' };
  const probe = await fresh.fetch(new Request('https://noctune-server.test/edit', { method: 'POST', headers: { Origin: env.ALLOWED_ORIGINS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'test-edit-code-1', playlistId: 'does-not-exist', op: 'add', trackIds: ['x'] }) }), badEnv);
  check('server: wrong/linked folder setting still finds the playlists', probe.status === 404 && (await probe.json()).error === 'playlist-not-found', `HTTP ${probe.status}`);
  check('server: correct code still works for others', (await bridge.call('/verify', { code: 'test-edit-code-1' }, { ip: '6.6.6.6' })).status === 200);

  await h.finish([O, F]);
})().catch((e) => { console.error(e); h.server.close(); process.exit(2); });
