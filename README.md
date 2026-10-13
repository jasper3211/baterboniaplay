# BaterboniaPlay

An installable music library and playlist app that keeps your songs in Google Drive. Friends can
listen without signing in, and help edit public playlists.

**Live:** <https://baterboniaplay.netlify.app>

## Features

- **Google Drive library** — the owner signs in with Google; songs and playlists sync to a shared
  Drive folder. Listeners open the app with no login and play from the shared folder.
- **Works offline** — a service worker caches the app; songs are stored on the device in IndexedDB,
  with a "Download all" option.
- **Playlists** — public playlists live in the shared folder, private ones in the owner's own Drive.
- **Collaborative playlists** — friends can add and remove songs in public playlists with an edit
  code, through a small Cloudflare Worker that writes to Drive with a service account. Changes show
  instantly and roll back with an explanation if the server refuses them.
- **Synced lyrics** — fetched from [LRCLIB](https://lrclib.net), matched automatically per song,
  shown karaoke-style, and cached. The owner can pick the right lyrics for everyone; listeners can
  fix them for themselves.
- **Full-screen player** — two-column desktop player with a browser fullscreen button.

## How it's built

```
app/       the PWA — plain HTML, CSS and JavaScript, no framework, no build step
worker/    Cloudflare Worker for collaborative playlist edits
tests/     Playwright end-to-end tests
```

- **No build step.** `app/` is deployed as-is (Netlify).
- **The Worker** checks the edit code (rate-limited against guessing), refuses other websites and
  private playlists, signs its own Google service-account token, and only touches the shared
  playlists folder. Its secrets (`SERVICE_ACCOUNT_JSON`, `EDIT_CODE`) are Cloudflare settings and
  are not in this repo.
- **Google keys in `app/index.html`** are browser keys, visible to any visitor by design, and
  restricted in Google Cloud to the app's own domain.

## Tests

End-to-end tests drive the real app in Chromium across several simulated devices (owner, friend,
listener). Google sign-in, Google Drive and LRCLIB are replaced by in-test fakes (`tests/fake-drive.cjs`),
and the real Worker code runs inside the test against the same fake Drive (`tests/worker-bridge.cjs`).
No network or Google account is needed.

| File | Covers |
| --- | --- |
| `tests/lyrics-test.cjs` | automatic matching, karaoke sync, fallbacks, owner fix shared via Drive, listener fix kept local, cache, Download all |
| `tests/expiry-test.cjs` | an expired Google sign-in is renewed and pending changes still reach Drive |
| `tests/collab-test.cjs` | friends editing public playlists through the Worker: edit codes, instant UI with rollback, merges with the owner's edits, and the Worker's security checks |

```bash
npm install
npx playwright install chromium
npm test
```

The audio files in `tests/audio/` are generated sine tones; only their file names imitate song titles.

## Run the app locally

```bash
npm run serve        # serves app/ on http://localhost:3000
```

Google sign-in only works on origins allowed for the OAuth client, so locally you get listener mode.

## Author

**Ryan Jasper Macapobre** — [portfolio](https://portfoliojasmacs.netlify.app) ·
[LinkedIn](https://www.linkedin.com/in/ryanjaspermacs/)
