// Owner edits made after the 1-hour Google sign-in expired must still reach Drive (and other devices).
const { createHarness } = require('./harness.cjs');
const h = createHarness(8772);
const { drive, check, sleep, until, device, open, addSongs, connectOwner, shareLibrary } = h;

const publicPlaylists = () => {
  const f = [...drive.files.values()].find((x) => x.name === 'public-playlists.json' && !x.trashed);
  return f ? JSON.parse(f.data.toString('utf8')).playlists : [];
};
const tokenRequests = (page) => page.evaluate(() => window.__tokenRequests || 0);
// "An hour later": drop the tab's saved token and reopen, exactly what an expired sign-in looks like.
const expireSignIn = async (page) => { await page.evaluate(() => sessionStorage.clear()); await open(page); await sleep(400); };

(async () => {
  await h.start();
  const O = await device('owner', 'owner');
  await open(O.page);
  await addSongs(O.page, ['5 Seconds of Summer - Amnesia (Official Video).mp3', 'Mystery Track.mp3']);
  await connectOwner(O.page);
  shareLibrary();

  await expireSignIn(O.page);
  check('sign-in expired: app is waiting for a sync tap', ['stale', 'pending'].includes(await O.page.getAttribute('#sync-btn', 'data-state')), await O.page.getAttribute('#sync-btn', 'data-state'));
  const before = await tokenRequests(O.page);

  await O.page.click('[data-view-tab="playlists"]');
  await O.page.click('[data-action="new-playlist"]');
  await O.page.fill('#playlist-name', 'Road Trip');
  await O.page.click('.choice__option:has(input[value="public"])');
  await O.page.click('#playlist-save');
  check('expired sign-in is renewed right away', await until(async () => (await tokenRequests(O.page)) > before, 5000));
  check('public playlist reaches Drive without tapping Sync', await until(() => publicPlaylists().some((p) => p.name === 'Road Trip')), JSON.stringify(publicPlaylists().map((p) => p.name)));

  const L = await device('listener', 'other', { viewport: { width: 390, height: 800 } });
  await open(L.page);
  await L.page.click('[data-view-tab="playlists"]');
  await sleep(300);
  check('other device sees the public playlist', /Road Trip/.test(await L.page.textContent('#playlist-grid')));

  await expireSignIn(O.page);
  await O.page.click('[data-view-tab="songs"]');
  await sleep(200);
  await O.page.click('#track-rows .track:has-text("Amnesia") [data-row="menu"]');
  await O.page.click('#track-menu [data-cmd="add-to-playlist"]');
  await O.page.click('#atp-list .atp-item:has-text("Road Trip")');
  check('adding a song after expiry also reaches Drive', await until(() => (publicPlaylists()[0] || { trackIds: [] }).trackIds.length === 1), `${(publicPlaylists()[0] || { trackIds: [] }).trackIds.length} songs`);

  await h.finish([O, L]);
})().catch((e) => { console.error(e); h.server.close(); process.exit(2); });
