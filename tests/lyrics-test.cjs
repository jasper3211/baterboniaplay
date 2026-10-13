// Lyrics: automatic matching, karaoke sync, fallbacks, owner fix shared via Drive, listener fix local, cache, Download all.
const path = require('path');
const { createHarness } = require('./harness.cjs');
const h = createHarness(8771);
const { drive, check, sleep, until, device, open, addSongs, connectOwner, shareLibrary, SHOTS } = h;

const LRC = {
  101: { id: 101, trackName: 'Amnesia', artistName: '5 Seconds of Summer', duration: 20, syncedLyrics: '[00:01.00] First line\n[00:05.00] Second line\n[00:10.00] Third line\n[00:15.00] Fourth line', plainLyrics: 'First line\nSecond line\nThird line\nFourth line' },
  102: { id: 102, trackName: 'Amnesia (Live)', artistName: '5 Seconds of Summer', duration: 262, syncedLyrics: '[00:01.00] Live first\n[00:06.00] Live second', plainLyrics: 'Live first\nLive second' },
  201: { id: 201, trackName: 'Sunflower', artistName: 'Rex Orange County', duration: 15, syncedLyrics: null, plainLyrics: 'Plain line one\nPlain line two' },
};
const lrc = { queries: [], gets: [], down: false };
async function lrclib(route) {
  if (lrc.down) return route.abort('failed');
  const url = new URL(route.request().url());
  const headers = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
  if (url.pathname === '/api/search') {
    const q = url.searchParams.get('q');
    lrc.queries.push(q);
    const lq = q.toLowerCase();
    const found = lq.includes('amnesia') ? [LRC[102], LRC[101]] : lq.includes('sunflower') ? [LRC[201]] : [];
    return route.fulfill({ status: 200, headers, body: JSON.stringify(found) });
  }
  const get = /^\/api\/get\/(\d+)$/.exec(url.pathname);
  if (get) {
    lrc.gets.push(get[1]);
    return LRC[get[1]] ? route.fulfill({ status: 200, headers, body: JSON.stringify(LRC[get[1]]) }) : route.fulfill({ status: 404, headers, body: '{}' });
  }
  return route.fulfill({ status: 404, headers, body: '{}' });
}

const lyricLines = (page) => page.$$eval('#lyrics-scroll .lyric-line', (n) => n.map((x) => x.textContent));
const activeLine = (page) => page.$eval('#lyrics-scroll', (s) => (s.querySelector('.is-active') || {}).textContent || '');
const lyricsText = (page) => page.textContent('#lyrics-scroll');
async function playSong(page, title) {
  await page.click(`#track-rows .track:has-text("${title}") .track__title`);
  await page.waitForFunction(() => !document.getElementById('audio').paused, null, { timeout: 15000 });
}
async function openLyrics(page) {
  if (!(await page.isVisible('#now-playing'))) {
    if (await page.isVisible('.player__side [data-action="expand"]')) await page.click('.player__side [data-action="expand"]');
    else await page.click('.player__meta');
    await page.waitForSelector('#now-playing[open]');
  }
  if ((await page.getAttribute('#now-playing [data-action="lyrics"]', 'aria-pressed')) !== 'true') await page.click('#now-playing [data-action="lyrics"]');
  await page.waitForFunction(() => !/Finding lyrics/.test(document.getElementById('lyrics-scroll').textContent), null, { timeout: 15000 });
}
async function closePlayer(page) { if (await page.isVisible('#now-playing')) await page.click('#now-playing [data-action="collapse"]'); }
const amnesiaFile = () => [...drive.files.values()].find((f) => /Amnesia/.test(f.name));

(async () => {
  await h.start();
  const O = await device('owner', 'owner', { lrclib });
  await open(O.page);
  await addSongs(O.page, ['5 Seconds of Summer - Amnesia (Official Video).mp3', 'Rex Orange County - Sunflower (Official Audio).mp3', 'Mystery Track.mp3']);
  await connectOwner(O.page);
  shareLibrary();
  await open(O.page);
  await O.page.waitForFunction(() => document.getElementById('sync-btn').dataset.state === 'synced', null, { timeout: 30000 });

  await playSong(O.page, 'Amnesia');
  await openLyrics(O.page);
  check('auto: cleaned search', lrc.queries[0] === '5 Seconds of Summer Amnesia', lrc.queries[0]);
  check('auto: version matching the song length', (await lyricLines(O.page))[0] === 'First line', (await lyricLines(O.page)).join(' | '));
  await O.page.evaluate(() => { document.getElementById('audio').currentTime = 10.5; });
  check('karaoke: current line follows the song', await until(async () => (await activeLine(O.page)) === 'Third line', 5000));
  await O.page.click('#lyrics-scroll .lyric-line:has-text("Fourth line")');
  await sleep(300);
  check('tap a line to jump there', Math.abs((await O.page.evaluate(() => document.getElementById('audio').currentTime)) - 15) < 1.2);
  await O.page.screenshot({ path: path.join(SHOTS, 'lyrics-desktop.png') });

  await closePlayer(O.page);
  await playSong(O.page, 'Sunflower');
  await openLyrics(O.page);
  check('plain lyrics fallback', /Plain line one/.test(await lyricsText(O.page)));
  await closePlayer(O.page);
  await playSong(O.page, 'Mystery');
  await openLyrics(O.page);
  check('no match: says so + search', /No lyrics found/.test(await lyricsText(O.page)));

  await closePlayer(O.page);
  await playSong(O.page, 'Amnesia');
  await openLyrics(O.page);
  await O.page.click('#lyrics-fix');
  await O.page.waitForSelector('#lyrics-results .lyrics-result');
  check('owner told everyone will see the fix', /everyone/i.test(await O.page.textContent('#lyrics-scope')));
  await O.page.click('#lyrics-results .lyrics-result:has-text("Amnesia (Live)")');
  await O.page.waitForFunction(() => /Live first/.test(document.getElementById('lyrics-scroll').textContent), null, { timeout: 10000 });
  check('owner fix saved with the song in Drive', await until(() => amnesiaFile().properties && amnesiaFile().properties.ly === '102'));

  const L = await device('listener', 'other', { viewport: { width: 390, height: 800 }, lrclib });
  await open(L.page);
  await playSong(L.page, 'Amnesia');
  await openLyrics(L.page);
  check('listener gets the owner\'s choice', /Live first/.test(await lyricsText(L.page)));
  await L.page.click('#lyrics-fix');
  await L.page.waitForSelector('#lyrics-results .lyrics-result');
  await L.page.click('#lyrics-results .lyrics-result:has-text("Amnesia"):not(:has-text("Live"))');
  await L.page.waitForFunction(() => /First line/.test(document.getElementById('lyrics-scroll').textContent), null, { timeout: 10000 });
  await sleep(800);
  check('listener fix never touches Drive', amnesiaFile().properties.ly === '102');

  // Owner fix made after the sign-in expired still reaches Drive.
  await O.page.evaluate(() => sessionStorage.clear());
  await open(O.page);
  await playSong(O.page, 'Amnesia');
  await openLyrics(O.page);
  await O.page.click('#lyrics-fix');
  await O.page.waitForSelector('#lyrics-results .lyrics-result');
  await O.page.click('#lyrics-results .lyrics-result:has-text("Amnesia"):not(:has-text("Live"))');
  check('owner fix after sign-in expiry still reaches Drive', await until(() => amnesiaFile().properties.ly === '101'), amnesiaFile().properties.ly);

  lrc.down = true;
  await closePlayer(O.page);
  await open(O.page);
  await playSong(O.page, 'Amnesia');
  await openLyrics(O.page);
  check('cached lyrics when LRCLIB is down', /First line/.test(await lyricsText(O.page)));
  lrc.down = false;

  const P = await device('phone2', 'other', { viewport: { width: 390, height: 800 }, lrclib });
  await open(P.page);
  await P.page.click('#sync-btn');
  await P.page.click('[data-drive="download-all"]');
  await P.page.waitForSelector('#confirm-dialog[open]');
  check('Download all mentions lyrics', /lyrics/i.test(await P.page.textContent('#confirm-message')));
  await P.page.click('#confirm-ok');
  await P.page.waitForFunction(() => /with lyrics saved/.test(document.getElementById('drive-body').textContent), null, { timeout: 40000 }).catch(() => {});
  await P.page.keyboard.press('Escape');
  lrc.down = true;
  await P.ctx.route('https://www.googleapis.com/**', (r) => r.abort('internetdisconnected'));
  await playSong(P.page, 'Sunflower');
  await openLyrics(P.page);
  check('offline after Download all: lyrics for a song never opened', /Plain line one/.test(await lyricsText(P.page)));

  await h.finish([O, L, P]);
})().catch((e) => { console.error(e); h.server.close(); process.exit(2); });
