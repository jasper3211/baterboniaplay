'use strict';

(() => {
  /* =========================================================
     Configuration
     ========================================================= */
  const DB_NAME = 'my-music-library';
  const DB_VERSION = 1;
  const PREFS_KEY = 'my-music:prefs:v1';
  const UNKNOWN_ARTIST = 'Unknown Artist';
  const UNKNOWN_ALBUM = 'Unknown Album';
  const SUPPORTED_EXTENSIONS = new Set(['mp3', 'wav', 'wave', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'weba']);
  const MAX_ARTWORK_BYTES = 5 * 1024 * 1024;
  const SEEK_STEP = 5;
  const VOLUME_STEP = 0.05;
  const MOBILE_QUERY = window.matchMedia('(max-width: 640px)');

  // Google Drive sync. Paste the OAuth Client ID into <meta name="google-client-id"> in index.html.
  const GOOGLE_CLIENT_ID = (document.querySelector('meta[name="google-client-id"]')?.content || '').trim();
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const DRIVE_API = 'https://www.googleapis.com/drive/v3';
  const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
  // Name of the existing folder in Google Drive. Do not change: the library is found by this folder.
  const DRIVE_FOLDER_NAME = 'BaterboniaPlay';
  const APP_NAME = 'Noctune';
  const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
  const DRIVE_PREFS_KEY = 'baterbonia:drive:v1';
  const DRIVE_TOKEN_KEY = 'baterbonia:drive-token';
  // Shared library: listeners read this public folder with an API key — no sign-in needed.
  const PUBLIC_FOLDER_ID = (document.querySelector('meta[name="drive-public-folder"]')?.content || '').trim();
  const GOOGLE_API_KEY = (document.querySelector('meta[name="google-api-key"]')?.content || '').trim();
  // Friends' playlist edits go through this small server (Cloudflare Worker) — see noctune-worker/worker.js.
  const PLAYLIST_SERVER = (document.querySelector('meta[name="playlist-edit-server"]')?.content || '').trim().replace(/\/+$/, '');
  const EDIT_CODE_KEY = 'baterbonia:playlist-edit-code';

  /* =========================================================
     Small utilities
     ========================================================= */
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  const escapeHtml = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const icon = (name, cls = '') =>
    `<svg class="icon ${cls}" aria-hidden="true" focusable="false"><use href="#i-${name}"></use></svg>`;

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
    const total = Math.floor(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  function formatTotalDuration(seconds) {
    if (seconds < 60) return `${Math.round(seconds)} sec`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h} hr ${m} min` : `${h} hr`;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
  }

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const extensionOf = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');
  const titleFromFileName = (name) => name.replace(/\.[^.]+$/, '').replace(/_+/g, ' ').trim() || name;
  const fingerprintOf = (file) => `${file.name.toLowerCase()}|${file.size}`;

  function makeId() {
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function hueFor(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
    return Math.abs(hash) % 360;
  }

  /** Error whose message is safe to show to the user as-is. */
  class UserFacingError extends Error {}

  /* =========================================================
     Storage — IndexedDB with an in-memory fallback
     ========================================================= */
  const requestToPromise = (request) =>
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

  const transactionDone = (tx) =>
    new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'));
    });

  const indexedDbStore = {
    persistent: true,
    db: null,

    async open() {
      if (!('indexedDB' in window)) throw new Error('IndexedDB is not available');
      this.db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('Database upgrade blocked by another tab'));
      });
    },

    getAllTracks() {
      return requestToPromise(this.db.transaction('tracks').objectStore('tracks').getAll());
    },

    getFile(id) {
      return requestToPromise(this.db.transaction('files').objectStore('files').get(id));
    },

    addTrack(track, file) {
      const tx = this.db.transaction(['tracks', 'files'], 'readwrite');
      tx.objectStore('files').put(file, track.id);
      tx.objectStore('tracks').put(track);
      return transactionDone(tx);
    },

    putTracks(tracks) {
      const tx = this.db.transaction('tracks', 'readwrite');
      const os = tx.objectStore('tracks');
      tracks.forEach((track) => os.put(track));
      return transactionDone(tx);
    },

    removeTrack(id) {
      const tx = this.db.transaction(['tracks', 'files'], 'readwrite');
      tx.objectStore('files').delete(id);
      tx.objectStore('tracks').delete(id);
      return transactionDone(tx);
    },

    clear() {
      const tx = this.db.transaction(['tracks', 'files'], 'readwrite');
      tx.objectStore('files').clear();
      tx.objectStore('tracks').clear();
      return transactionDone(tx);
    },
  };

  const memoryStore = {
    persistent: false,
    tracks: new Map(),
    files: new Map(),
    async open() {},
    async getAllTracks() { return Array.from(this.tracks.values()); },
    async getFile(id) { return this.files.get(id); },
    async addTrack(track, file) { this.tracks.set(track.id, track); this.files.set(track.id, file); },
    async putTracks(tracks) { tracks.forEach((track) => this.tracks.set(track.id, track)); },
    async removeTrack(id) { this.tracks.delete(id); this.files.delete(id); },
    async clear() { this.tracks.clear(); this.files.clear(); },
  };

  let store = memoryStore;

  /* =========================================================
     Metadata extraction (ID3v1/v2, MP4/M4A, FLAC, Ogg Vorbis/Opus)
     ========================================================= */
  const latin1 = new TextDecoder('latin1');
  const utf8 = new TextDecoder('utf-8');

  async function readBytes(file, start, end) {
    return new Uint8Array(await file.slice(start, end).arrayBuffer());
  }

  const uint32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
  const ascii = (b, start, end) => latin1.decode(b.subarray(start, end));

  function indexOfBytes(haystack, needle, from = 0) {
    outer: for (let i = from; i <= haystack.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }

  /** Remove ID3 "unsynchronisation" (0xFF 0x00 → 0xFF). */
  function removeUnsync(bytes) {
    const out = new Uint8Array(bytes.length);
    let n = 0;
    for (let i = 0; i < bytes.length; i++) {
      out[n++] = bytes[i];
      if (bytes[i] === 0xff && bytes[i + 1] === 0x00) i++;
    }
    return out.subarray(0, n);
  }

  function decodeId3Text(encoding, bytes) {
    let text;
    if (encoding === 1) {
      if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
      else text = new TextDecoder('utf-16le').decode(bytes);
    } else if (encoding === 2) text = new TextDecoder('utf-16be').decode(bytes);
    else if (encoding === 3) text = utf8.decode(bytes);
    else text = latin1.decode(bytes);
    return text.split('\0').map((part) => part.trim()).filter(Boolean).join(', ');
  }

  function skipTerminatedString(bytes, pos, encoding) {
    if (encoding === 1 || encoding === 2) {
      while (pos + 1 < bytes.length && !(bytes[pos] === 0 && bytes[pos + 1] === 0)) pos += 2;
      return pos + 2;
    }
    while (pos < bytes.length && bytes[pos] !== 0) pos++;
    return pos + 1;
  }

  function normalizeImageMime(mime, data) {
    mime = (mime || '').toLowerCase();
    if (mime === 'jpg' || mime === 'image/jpg') return 'image/jpeg';
    if (mime === 'png') return 'image/png';
    if (mime.startsWith('image/')) return mime;
    if (data && data[0] === 0x89 && data[1] === 0x50) return 'image/png';
    return 'image/jpeg';
  }

  function parseApicFrame(frame, isV22) {
    const encoding = frame[0];
    let pos = 1;
    let mime;
    if (isV22) {
      mime = ascii(frame, 1, 4);
      pos = 4;
    } else {
      const end = frame.indexOf(0, pos);
      mime = ascii(frame, pos, end);
      pos = end + 1;
    }
    if (mime === '-->') return null; // linked image, not embedded
    const pictureType = frame[pos];
    pos = skipTerminatedString(frame, pos + 1, encoding);
    const data = frame.slice(pos);
    return data.length ? { data, mime: normalizeImageMime(mime, data), pictureType } : null;
  }

  const ID3_TEXT_FRAMES = {
    TIT2: 'title', TT2: 'title',
    TPE1: 'artist', TP1: 'artist',
    TPE2: 'albumArtist', TP2: 'albumArtist',
    TALB: 'album', TAL: 'album',
    TYER: 'year', TYE: 'year', TDRC: 'year',
    TRCK: 'trackNo', TRK: 'trackNo',
  };

  async function readId3v2(file, header) {
    const version = header[3];
    const flags = header[5];
    const size = syncsafe(header, 6);
    let data = await readBytes(file, 10, 10 + size);
    if (flags & 0x80 && version < 4) data = removeUnsync(data);

    let pos = 0;
    if (flags & 0x40) pos = version === 3 ? 4 + uint32(data, 0) : version === 4 ? syncsafe(data, 0) : 0;

    const tags = {};
    const idLength = version === 2 ? 3 : 4;
    const headerLength = version === 2 ? 6 : 10;

    while (pos + headerLength <= data.length) {
      const id = ascii(data, pos, pos + idLength);
      if (!/^[A-Z0-9]+$/.test(id)) break; // reached padding

      let frameSize;
      if (version === 2) frameSize = (data[pos + 3] << 16) | (data[pos + 4] << 8) | data[pos + 5];
      else if (version === 4) frameSize = syncsafe(data, pos + 4);
      else frameSize = uint32(data, pos + 4);

      const start = pos + headerLength;
      const end = start + frameSize;
      if (frameSize <= 0 || end > data.length) break;
      pos = end;

      let frame = data.subarray(start, end);
      const formatFlags = version === 2 ? 0 : data[start - 1];
      if (version === 4) {
        if (formatFlags & 0x0c) continue; // compressed / encrypted
        if (formatFlags & 0x40) frame = frame.subarray(1);
        if (formatFlags & 0x01) frame = frame.subarray(4);
        if (formatFlags & 0x02) frame = removeUnsync(frame);
      } else if (version === 3) {
        if (formatFlags & 0xc0) continue;
        if (formatFlags & 0x20) frame = frame.subarray(1);
      }
      if (!frame.length) continue;

      const key = ID3_TEXT_FRAMES[id];
      if (key && !tags[key]) {
        tags[key] = decodeId3Text(frame[0], frame.subarray(1));
      } else if (id === 'APIC' || id === 'PIC') {
        const picture = parseApicFrame(frame, version === 2);
        // Prefer the front cover (type 3) if the file carries several images.
        if (picture && (!tags.picture || (picture.pictureType === 3 && tags.picture.pictureType !== 3))) tags.picture = picture;
      }
    }
    return tags;
  }

  async function readId3v1(file) {
    if (file.size < 128) return {};
    const b = await readBytes(file, file.size - 128, file.size);
    if (ascii(b, 0, 3) !== 'TAG') return {};
    const field = (start, end) => ascii(b, start, end).split('\0')[0].trim();
    return { title: field(3, 33), artist: field(33, 63), album: field(63, 93), year: field(93, 97) };
  }

  function* mp4Boxes(bytes, start, end) {
    let pos = start;
    while (pos + 8 <= end) {
      let size = uint32(bytes, pos);
      const type = ascii(bytes, pos + 4, pos + 8);
      let headerSize = 8;
      if (size === 1) {
        size = uint32(bytes, pos + 8) * 2 ** 32 + uint32(bytes, pos + 12);
        headerSize = 16;
      } else if (size === 0) size = end - pos;
      if (size < headerSize || pos + size > end) return;
      yield { type, start: pos + headerSize, end: pos + size };
      pos += size;
    }
  }

  const findMp4Box = (bytes, start, end, type) => {
    for (const box of mp4Boxes(bytes, start, end)) if (box.type === type) return box;
    return null;
  };

  async function readMp4(file) {
    // Walk top-level boxes using small header reads until "moov" is found.
    let offset = 0;
    let moov = null;
    while (offset + 8 <= file.size) {
      const h = await readBytes(file, offset, offset + 16);
      let size = uint32(h, 0);
      const type = ascii(h, 4, 8);
      let headerSize = 8;
      if (size === 1) {
        size = uint32(h, 8) * 2 ** 32 + uint32(h, 12);
        headerSize = 16;
      } else if (size === 0) size = file.size - offset;
      if (size < headerSize) break;
      if (type === 'moov') {
        if (size > 64 * 1024 * 1024) return {};
        moov = await readBytes(file, offset + headerSize, offset + size);
        break;
      }
      offset += size;
    }
    if (!moov) return {};

    const udta = findMp4Box(moov, 0, moov.length, 'udta');
    const meta = udta && findMp4Box(moov, udta.start, udta.end, 'meta');
    if (!meta) return {};
    // "meta" is normally a full box (4 bytes version/flags); QuickTime files omit them.
    const metaStart = ascii(moov, meta.start + 4, meta.start + 8) === 'hdlr' ? meta.start : meta.start + 4;
    const ilst = findMp4Box(moov, metaStart, meta.end, 'ilst');
    if (!ilst) return {};

    const tags = {};
    const keys = { '©nam': 'title', '©ART': 'artist', aART: 'albumArtist', '©alb': 'album', '©day': 'year' };
    for (const item of mp4Boxes(moov, ilst.start, ilst.end)) {
      const dataBox = findMp4Box(moov, item.start, item.end, 'data');
      if (!dataBox) continue;
      const typeIndicator = uint32(moov, dataBox.start) & 0xffffff;
      const value = moov.subarray(dataBox.start + 8, dataBox.end);
      if (keys[item.type]) tags[keys[item.type]] = utf8.decode(value).trim();
      else if (item.type === 'trkn' && value.length >= 4) tags.trackNo = String((value[2] << 8) | value[3]);
      else if (item.type === 'covr' && value.length && !tags.picture) {
        const mime = typeIndicator === 14 ? 'image/png' : typeIndicator === 13 ? 'image/jpeg' : normalizeImageMime('', value);
        tags.picture = { data: value.slice(), mime };
      }
    }
    return tags;
  }

  function parseFlacPicture(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 4; // picture type
    const mimeLength = view.getUint32(pos); pos += 4;
    const mime = ascii(bytes, pos, pos + mimeLength); pos += mimeLength;
    const descriptionLength = view.getUint32(pos); pos += 4 + descriptionLength;
    pos += 16; // width, height, depth, colours
    const length = view.getUint32(pos); pos += 4;
    const data = bytes.slice(pos, pos + length);
    return data.length ? { data, mime: normalizeImageMime(mime, data) } : null;
  }

  function parseVorbisComments(bytes, pos) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tags = {};
    const vendorLength = view.getUint32(pos, true);
    pos += 4 + vendorLength;
    const count = view.getUint32(pos, true);
    pos += 4;
    const keys = { TITLE: 'title', ARTIST: 'artist', ALBUM: 'album', ALBUMARTIST: 'albumArtist', DATE: 'year', TRACKNUMBER: 'trackNo' };
    for (let i = 0; i < count && pos + 4 <= bytes.length; i++) {
      const length = view.getUint32(pos, true);
      pos += 4;
      if (pos + length > bytes.length) break;
      const entry = utf8.decode(bytes.subarray(pos, pos + length));
      pos += length;
      const eq = entry.indexOf('=');
      if (eq < 0) continue;
      const key = entry.slice(0, eq).toUpperCase();
      const value = entry.slice(eq + 1).trim();
      if (keys[key] && !tags[keys[key]]) tags[keys[key]] = value;
      else if (key === 'METADATA_BLOCK_PICTURE' && !tags.picture) {
        try {
          tags.picture = parseFlacPicture(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
        } catch { /* ignore malformed artwork */ }
      }
    }
    return tags;
  }

  async function readFlac(file) {
    const tags = {};
    let offset = 4;
    for (let guard = 0; guard < 64 && offset + 4 <= file.size; guard++) {
      const h = await readBytes(file, offset, offset + 4);
      const isLast = h[0] & 0x80;
      const type = h[0] & 0x7f;
      const length = (h[1] << 16) | (h[2] << 8) | h[3];
      if (type === 4) Object.assign(tags, { ...parseVorbisComments(await readBytes(file, offset + 4, offset + 4 + length), 0), ...tags });
      else if (type === 6 && !tags.picture) tags.picture = parseFlacPicture(await readBytes(file, offset + 4, offset + 4 + length));
      offset += 4 + length;
      if (isLast) break;
    }
    return tags;
  }

  async function readOgg(file) {
    // Re-assemble the payload of the first pages so packets that span pages parse cleanly.
    const raw = await readBytes(file, 0, Math.min(file.size, 1024 * 1024));
    const chunks = [];
    let pos = 0;
    while (pos + 27 <= raw.length && ascii(raw, pos, pos + 4) === 'OggS' && chunks.length < 256) {
      const segments = raw[pos + 26];
      let length = 0;
      for (let i = 0; i < segments; i++) length += raw[pos + 27 + i];
      const start = pos + 27 + segments;
      chunks.push(raw.subarray(start, Math.min(start + length, raw.length)));
      pos = start + length;
    }
    const payload = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) { payload.set(chunk, offset); offset += chunk.length; }

    const vorbis = indexOfBytes(payload, [3, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]); // "\x03vorbis"
    if (vorbis >= 0) return parseVorbisComments(payload, vorbis + 7);
    const opus = indexOfBytes(payload, [0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73]); // "OpusTags"
    if (opus >= 0) return parseVorbisComments(payload, opus + 8);
    return {};
  }

  async function readTags(file) {
    try {
      const head = await readBytes(file, 0, 12);
      const magic = ascii(head, 0, 4);
      let tags = {};
      if (ascii(head, 0, 3) === 'ID3') tags = await readId3v2(file, head);
      else if (magic === 'fLaC') return await readFlac(file);
      else if (magic === 'OggS') return await readOgg(file);
      else if (ascii(head, 4, 8) === 'ftyp') return await readMp4(file);
      if (!tags.title || !tags.artist) {
        const v1 = await readId3v1(file);
        tags = { ...v1, ...Object.fromEntries(Object.entries(tags).filter(([, v]) => v)) };
      }
      return tags;
    } catch (error) {
      console.warn('Could not read tags for', file.name, error);
      return {};
    }
  }

  const artworkFromTags = (tags) =>
    tags.picture && tags.picture.data.length <= MAX_ARTWORK_BYTES
      ? new Blob([tags.picture.data], { type: tags.picture.mime })
      : null;

  /** Load the file into a throwaway audio element to confirm it decodes and get its duration. */
  function probeAudio(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const probe = document.createElement('audio');
      probe.preload = 'metadata';
      probe.muted = true;
      let settled = false;

      const finish = (ok, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        probe.removeAttribute('src');
        probe.load();
        URL.revokeObjectURL(url);
        ok ? resolve(value) : reject(value);
      };

      const timer = setTimeout(() => finish(false, new Error('Timed out reading audio')), 20000);

      probe.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(probe.duration)) return finish(true, probe.duration);
        // Some formats report Infinity until the end is seeked.
        probe.addEventListener('durationchange', () => {
          if (Number.isFinite(probe.duration)) finish(true, probe.duration);
        });
        probe.currentTime = 1e101;
        setTimeout(() => finish(true, 0), 3000);
      }, { once: true });

      probe.addEventListener('error', () => finish(false, new Error('Audio could not be decoded')), { once: true });
      probe.src = url;
    });
  }

  /* =========================================================
     State
     ========================================================= */
  const state = {
    loaded: false,
    tracks: [],
    view: [],
    query: '',
    sort: 'recent',

    currentId: null,     // track shown in the player
    contextCursor: null, // position in the play context (not moved by queued tracks)
    context: [],         // ordered ids the player walks through
    shuffleOrder: [],
    queue: [],           // "Add to Queue" ids, played before the context continues
    downloadingId: null, // song currently being fetched from Google Drive
    route: { view: 'songs' }, // songs · playlists · playlist (see parseRoute)

    isPlaying: false,
    shuffle: false,
    repeat: 'off', // off | all | one
    volume: 0.8,
    muted: false,
  };

  const audio = $('#audio');
  let loadedId = null;  // id whose blob is currently attached to <audio>
  let audioUrl = null;  // object URL for the attached blob
  let loadToken = 0;    // guards against out-of-order loads
  let isSeeking = false;
  let importChain = Promise.resolve();
  let isImporting = false;
  let mediaSessionTrackId = null;
  const artworkUrls = new Map();

  const getTrack = (id) => (id ? state.tracks.find((t) => t.id === id) || null : null);

  /* =========================================================
     Preferences (localStorage)
     ========================================================= */
  function loadPrefs() {
    try {
      const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      if (typeof prefs.volume === 'number') state.volume = clamp(prefs.volume, 0, 1);
      state.muted = !!prefs.muted;
      state.shuffle = !!prefs.shuffle;
      if (['off', 'all', 'one'].includes(prefs.repeat)) state.repeat = prefs.repeat;
      if (['recent', 'title-asc', 'title-desc', 'artist', 'duration'].includes(prefs.sort)) state.sort = prefs.sort;
      return prefs;
    } catch {
      return {};
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        volume: state.volume,
        muted: state.muted,
        shuffle: state.shuffle,
        repeat: state.repeat,
        sort: state.sort,
        lastTrackId: state.currentId,
      }));
    } catch { /* storage full or blocked — preferences are optional */ }
  }

  /* =========================================================
     DOM references
     ========================================================= */
  const el = {
    topbar: $('#topbar'),
    search: $('.search'),
    searchInput: $('#search-input'),
    searchClear: $('#search-clear'),
    searchOpen: $('#search-open'),
    stats: $('#library-stats'),
    toolbar: $('#library-toolbar'),
    sort: $('#sort-select'),
    results: $('#results-count'),
    clearLibrary: $('#clear-library'),
    tracklist: $('#tracklist'),
    rows: $('#track-rows'),
    loading: $('#loading-state'),
    empty: $('#empty-state'),
    noResults: $('#no-results'),
    player: $('#player'),
    nowPlaying: $('#now-playing'),
    addDialog: $('#add-dialog'),
    dropzone: $('#dropzone'),
    fileInput: $('#file-input'),
    importPanel: $('#import'),
    importTitle: $('#import-title'),
    importCount: $('#import-count'),
    importBar: $('#import-bar'),
    importList: $('#import-list'),
    importFoot: $('#import-foot'),
    importMore: $('#import-more'),
    confirmDialog: $('#confirm-dialog'),
    confirmTitle: $('#confirm-title'),
    confirmMessage: $('#confirm-message'),
    confirmOk: $('#confirm-ok'),
    detailsDialog: $('#details-dialog'),
    detailsBody: $('#details-body'),
    menu: $('#track-menu'),
    toasts: $('#toasts'),
    npBackdrop: $('#np-backdrop'),
    npFullscreen: $('#now-playing [data-action="fullscreen"]'),
    collabDialog: $('#collab-dialog'),
    collabForm: $('#collab-form'),
    collabCode: $('#collab-code'),
    collabError: $('#collab-error'),
    collabSubmit: $('#collab-submit'),
    lyricsScroll: $('#lyrics-scroll'),
    lyricsCredit: $('#lyrics-credit'),
    lyricsFix: $('#lyrics-fix'),
    lyricsDialog: $('#lyrics-dialog'),
    lyricsSearchForm: $('#lyrics-search-form'),
    lyricsQuery: $('#lyrics-query'),
    lyricsScope: $('#lyrics-scope'),
    lyricsResults: $('#lyrics-results'),
    lyricsNone: $('#lyrics-none'),
    syncBtn: $('#sync-btn'),
    driveDialog: $('#drive-dialog'),
    driveBody: $('#drive-body'),
    driveFoot: $('#drive-foot'),
    title: $('#library-title'),
    backLink: $('#back-link'),
    playlistActions: $('#playlist-actions'),
    playlistGrid: $('#playlist-grid'),
    playlistEmpty: $('#playlist-empty'),
    sortControl: $('#sort-control'),
    playlistDialog: $('#playlist-dialog'),
    playlistDialogTitle: $('#playlist-dialog-title'),
    playlistForm: $('#playlist-form'),
    playlistName: $('#playlist-name'),
    playlistSave: $('#playlist-save'),
    addToPlaylistDialog: $('#add-to-playlist-dialog'),
    atpSong: $('#atp-song'),
    atpList: $('#atp-list'),
  };
  const seekRanges = $$('[data-role="seek"]');
  const volumeRanges = $$('[data-role="volume"]');
  const bound = (name) => $$(`[data-bind="${name}"]`);

  /* =========================================================
     Toasts
     ========================================================= */
  function raiseToasts() {
    // The toast container is a popover so it can appear above open modal dialogs.
    if (typeof el.toasts.showPopover !== 'function') return;
    try {
      if (el.toasts.matches(':popover-open')) el.toasts.hidePopover();
      if (el.toasts.childElementCount) el.toasts.showPopover();
    } catch { /* popover unsupported state */ }
  }

  function toast(message, type = 'success', duration = 3400) {
    const node = document.createElement('div');
    node.className = `toast toast--${type}`;
    if (type === 'error') node.setAttribute('role', 'alert');
    const iconName = type === 'error' ? 'x' : type === 'info' ? 'info' : 'check';
    node.innerHTML = `${icon(iconName, 'toast__icon')}<span>${escapeHtml(message)}</span>`;
    el.toasts.append(node);
    while (el.toasts.childElementCount > 4) el.toasts.firstElementChild.remove();
    raiseToasts();

    setTimeout(() => {
      node.classList.add('is-leaving');
      node.addEventListener('animationend', () => {
        node.remove();
        if (!el.toasts.childElementCount) raiseToasts();
      }, { once: true });
    }, duration);
  }

  /* =========================================================
     Artwork
     ========================================================= */
  function artworkUrl(track) {
    if (!track || !track.artwork) return null;
    if (!artworkUrls.has(track.id)) artworkUrls.set(track.id, URL.createObjectURL(track.artwork));
    return artworkUrls.get(track.id);
  }

  function revokeArtwork(id) {
    const url = artworkUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    artworkUrls.delete(id);
  }

  function coverMarkup(track) {
    if (!track) return `<span class="cover__ph cover__ph--empty">${icon('music')}</span>`;
    const url = artworkUrl(track);
    if (url) return `<img src="${url}" alt="" decoding="async">`;
    const glyph = (track.title.match(/[\p{L}\p{N}]/u) || ['♪'])[0].toUpperCase();
    const seed = track.album !== UNKNOWN_ALBUM ? track.album : track.title;
    return `<span class="cover__ph" style="--h:${hueFor(seed)}">${escapeHtml(glyph)}</span>`;
  }

  /* =========================================================
     Library view (search + sort + render)
     ========================================================= */
  const SORTERS = {
    recent: (a, b) => b.dateAdded - a.dateAdded || a.batchIndex - b.batchIndex,
    'title-asc': (a, b) => collator.compare(a.title, b.title),
    'title-desc': (a, b) => collator.compare(b.title, a.title),
    artist: (a, b) =>
      collator.compare(a.artist, b.artist) ||
      collator.compare(a.album, b.album) ||
      (parseInt(a.trackNo, 10) || 0) - (parseInt(b.trackNo, 10) || 0) ||
      collator.compare(a.title, b.title),
    duration: (a, b) => a.duration - b.duration || collator.compare(a.title, b.title),
  };

  const sortTracks = (list) => list.slice().sort(SORTERS[state.sort] || SORTERS.recent);

  function computeView(base = state.tracks, sorted = true) {
    const terms = state.query.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = terms.length
      ? base.filter((t) => {
          const haystack = `${t.title} ${t.artist} ${t.album} ${t.fileName}`.toLowerCase();
          return terms.every((term) => haystack.includes(term));
        })
      : base;
    return sorted ? sortTracks(matches) : matches.slice(); // playlists keep their own order
  }

  function rowMarkup(track, index) {
    const title = escapeHtml(track.title);
    const artist = escapeHtml(track.artist);
    return `
      <li class="track${track.remoteOnly ? ' is-remote' : ''}" data-id="${track.id}">
        <div class="track__index">
          <span class="track__num">${index + 1}</span>
          <span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>
          <button class="track__play" type="button" data-row="play" aria-label="Play ${title}">
            ${icon('play', 'icon--play')}${icon('pause', 'icon--pause')}
          </button>
        </div>
        <div class="track__main">
          <span class="cover cover--sm">${coverMarkup(track)}</span>
          <div class="track__text">
            <span class="track__title-row">
              <span class="track__title">${title}</span>
              ${track.remoteOnly ? `<span class="track__badge" title="In Google Drive — downloads when you play it">${icon('cloud')}<span class="sr-only">(in Google Drive)</span></span>` : ''}
            </span>
            <span class="track__sub${track.artist === UNKNOWN_ARTIST ? ' is-unknown' : ''}">${artist}</span>
          </div>
        </div>
        <div class="track__artist${track.artist === UNKNOWN_ARTIST ? ' is-unknown' : ''}">${artist}</div>
        <div class="track__album${track.album === UNKNOWN_ALBUM ? ' is-unknown' : ''}">${escapeHtml(track.album)}</div>
        <div class="track__duration">${formatTime(track.duration)}</div>
        <div class="track__actions">
          <button class="icon-btn track__more" type="button" data-row="menu" aria-haspopup="menu" aria-expanded="false" aria-label="More options for ${title}">
            ${icon('more')}
          </button>
        </div>
      </li>`;
  }

  function renderLibrary() {
    const route = resolveRoute();
    renderViewChrome(route);
    el.loading.hidden = state.loaded;

    if (route.view === 'playlists') {
      state.view = [];
      el.rows.innerHTML = '';
      el.toolbar.hidden = true;
      el.tracklist.hidden = true;
      el.empty.hidden = true;
      el.noResults.hidden = true;
      el.playlistEmpty.hidden = true;
      el.playlistGrid.hidden = !state.loaded;
      if (state.loaded) renderPlaylistGrid();
      return;
    }

    const inPlaylist = route.view === 'playlist';
    const base = inPlaylist ? playlistTracks(route.playlist) : state.tracks;
    state.view = computeView(base, !inPlaylist);
    const total = base.length;
    const shown = state.view.length;

    if (!inPlaylist) {
      const totalSeconds = state.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
      el.stats.textContent = !state.loaded ? '\u00a0' : total ? `${plural(total, 'song')} · ${formatTotalDuration(totalSeconds)}` : 'No songs yet';
    }
    el.playlistGrid.hidden = true;
    el.toolbar.hidden = !state.loaded || total === 0;
    el.sortControl.hidden = inPlaylist;
    el.clearLibrary.hidden = inPlaylist;
    el.results.textContent = state.query ? plural(shown, 'result') : '';
    el.empty.hidden = !state.loaded || inPlaylist || total > 0;
    el.playlistEmpty.hidden = !state.loaded || !inPlaylist || total > 0;
    el.noResults.hidden = !state.loaded || total === 0 || shown > 0;
    el.tracklist.hidden = shown === 0;
    el.rows.innerHTML = state.view.map(rowMarkup).join('');
    updateRowStates();
  }

  /** Cheap update of play state on rows without rebuilding the list. */
  function updateRowStates() {
    for (const row of el.rows.children) {
      const isCurrent = row.dataset.id === state.currentId;
      const isPlaying = isCurrent && state.isPlaying;
      row.classList.toggle('is-current', isCurrent);
      row.classList.toggle('is-playing', isPlaying);
      if (isCurrent) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
      const button = row.querySelector('.track__play');
      const title = row.querySelector('.track__title').textContent;
      button.setAttribute('aria-label', `${isPlaying ? 'Pause' : 'Play'} ${title}`);
    }
  }

  /* =========================================================
     Player UI
     ========================================================= */
  function currentDuration() {
    if (loadedId && loadedId === state.currentId && Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
    return getTrack(state.currentId)?.duration || 0;
  }

  const setRangeFill = (range) => {
    const pct = ((range.value - range.min) / (range.max - range.min)) * 100;
    range.style.setProperty('--fill', `${pct}%`);
  };

  function renderPlayer() {
    const track = getTrack(state.currentId);
    el.player.classList.toggle('is-idle', !track);

    bound('title').forEach((node) => { node.textContent = track ? track.title : 'Nothing playing'; });
    const downloading = track && state.downloadingId === track.id;
    bound('artist').forEach((node) => {
      node.textContent = !track ? 'Pick a song to start listening' : downloading ? 'Downloading from Google Drive…' : track.artist;
    });
    bound('cover').forEach((node) => { node.innerHTML = coverMarkup(track); });
    const art = artworkUrl(track);
    el.npBackdrop.hidden = !art;
    el.npBackdrop.style.backgroundImage = art ? `url("${art}")` : '';
    el.nowPlaying.style.setProperty('--h', track ? hueFor(track.album !== UNKNOWN_ALBUM ? track.album : track.title) : 30);

    $$('[data-needs-track]').forEach((node) => { node.disabled = !track; });

    $$('[data-action="toggle"]').forEach((button) => {
      button.setAttribute('aria-label', state.isPlaying ? 'Pause' : 'Play');
      button.querySelector('use').setAttribute('href', state.isPlaying ? '#i-pause' : '#i-play');
    });

    $$('[data-action="shuffle"]').forEach((button) => {
      button.setAttribute('aria-pressed', String(state.shuffle));
      button.setAttribute('aria-label', state.shuffle ? 'Shuffle: on' : 'Shuffle: off');
    });

    $$('[data-action="repeat"]').forEach((button) => {
      button.setAttribute('aria-pressed', String(state.repeat !== 'off'));
      button.setAttribute('aria-label', `Repeat: ${state.repeat === 'all' ? 'all' : state.repeat === 'one' ? 'one song' : 'off'}`);
      button.querySelector('use').setAttribute('href', state.repeat === 'one' ? '#i-repeat-one' : '#i-repeat');
    });

    document.title = track && state.isPlaying ? `${track.title} · ${track.artist}` : APP_NAME;
    updateProgress();
    updateMediaSession(track);
    refreshLyricsPanel();
  }

  function updateProgress() {
    const duration = currentDuration();
    const current = loadedId && loadedId === state.currentId ? audio.currentTime : 0;
    const ratio = duration ? clamp(current / duration, 0, 1) : 0;

    if (!isSeeking) {
      seekRanges.forEach((range) => {
        range.value = Math.round(ratio * 1000);
        setRangeFill(range);
        range.setAttribute('aria-valuetext', `${formatTime(current)} of ${formatTime(duration)}`);
      });
      bound('current').forEach((node) => { node.textContent = formatTime(current); });
    }
    bound('duration').forEach((node) => { node.textContent = formatTime(duration); });
    bound('mini-fill').forEach((node) => { node.style.width = `${ratio * 100}%`; });
  }

  function updateVolumeUI() {
    const level = state.muted ? 0 : state.volume;
    volumeRanges.forEach((range) => {
      range.value = Math.round(level * 100);
      setRangeFill(range);
      range.setAttribute('aria-valuetext', `${Math.round(level * 100)}%`);
    });
    const iconName = level === 0 ? 'mute' : level < 0.5 ? 'volume-low' : 'volume';
    $$('[data-action="mute"]').forEach((button) => {
      button.setAttribute('aria-pressed', String(level === 0));
      button.setAttribute('aria-label', level === 0 ? 'Unmute' : 'Mute');
      button.querySelector('use').setAttribute('href', `#i-${iconName}`);
    });
  }

  function updateMediaSession(track) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = track ? (state.isPlaying ? 'playing' : 'paused') : 'none';
      if (mediaSessionTrackId === (track && track.id)) return;
      mediaSessionTrackId = track ? track.id : null;
      navigator.mediaSession.metadata = track
        ? new MediaMetadata({
            title: track.title,
            artist: track.artist,
            album: track.album,
            artwork: track.artwork ? [{ src: artworkUrl(track), type: track.artwork.type }] : [],
          })
        : null;
    } catch { /* Media Session is a progressive enhancement */ }
  }

  /* =========================================================
     Playback
     ========================================================= */
  function makeShuffleOrder(ids, firstId) {
    const rest = ids.filter((id) => id !== firstId);
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    return ids.includes(firstId) ? [firstId, ...rest] : rest;
  }

  function setContext(ids, startId) {
    state.context = ids.slice();
    state.shuffleOrder = state.shuffle ? makeShuffleOrder(ids, startId) : [];
  }

  const playbackOrder = () => (state.shuffle ? state.shuffleOrder : state.context);

  function releaseAudio() {
    loadToken++;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioUrl = null;
    loadedId = null;
  }

  /** Attach only the requested track's blob to the audio element. */
  async function loadTrack(id) {
    const token = ++loadToken;
    let blob = await store.getFile(id);
    if (!blob && getTrack(id)?.remoteOnly) blob = await downloadFromDrive(id);
    if (token !== loadToken) return false; // a newer request superseded this one
    if (!blob) throw new UserFacingError("This song's file is missing from storage.");
    const previousUrl = audioUrl;
    audioUrl = URL.createObjectURL(blob);
    loadedId = id;
    audio.src = audioUrl;
    if (previousUrl) URL.revokeObjectURL(previousUrl);
    return true;
  }

  async function ensureLoaded() {
    if (!state.currentId) return false;
    if (loadedId !== state.currentId) {
      if (!(await loadTrack(state.currentId))) return false;
    }
    if (audio.readyState < 1) {
      await new Promise((resolve, reject) => {
        audio.addEventListener('loadedmetadata', resolve, { once: true });
        audio.addEventListener('error', reject, { once: true });
      });
    }
    return true;
  }

  function handlePlayError(error) {
    if (!error || error.name === 'AbortError') return;
    if (error.name === 'NotAllowedError') {
      toast('Press play to start listening', 'info');
      return;
    }
    state.isPlaying = false;
    renderPlayer();
    updateRowStates();
    // Decode failures are reported once by the <audio> "error" listener.
    if (error.name === 'NotSupportedError' || error instanceof Event) return;
    toast(error instanceof UserFacingError ? error.message : "This song couldn't be played", 'error');
  }

  async function playTrack(id, { context, fromQueue = false } = {}) {
    if (!getTrack(id)) return;
    if (context) setContext(context, id);
    else if (!state.context.length) setContext(sortTracks(state.tracks).map((t) => t.id), id);
    if (!fromQueue) state.contextCursor = id;

    state.currentId = id;
    renderPlayer();
    updateRowStates();
    savePrefs();

    try {
      if (!(await loadTrack(id))) return;
      await audio.play();
    } catch (error) {
      handlePlayError(error);
    }
  }

  const playFromView = (id) => playTrack(id, { context: state.view.map((t) => t.id) });

  async function togglePlay() {
    if (!state.currentId) {
      if (state.view.length) playFromView(state.view[0].id);
      return;
    }
    if (loadedId !== state.currentId) return playTrack(state.currentId);
    if (audio.paused) {
      try { await audio.play(); } catch (error) { handlePlayError(error); }
    } else {
      audio.pause();
    }
  }

  /** Offline, only songs already on this device can play. */
  const canPlayNow = (id) => !isOffline() || !(getTrack(id) || {}).remoteOnly;
  const nextPlayable = (order, index) => {
    while (index < order.length && !canPlayNow(order[index])) index++;
    return index;
  };

  function playNext({ auto = false } = {}) {
    while (state.queue.length && !canPlayNow(state.queue[0])) state.queue.shift();
    if (state.queue.length) {
      playTrack(state.queue.shift(), { fromQueue: true });
      return;
    }
    if (!state.context.length && state.tracks.length) setContext(sortTracks(state.tracks).map((t) => t.id), state.currentId);
    const order = playbackOrder();
    if (!order.length) return;

    let index = nextPlayable(order, order.indexOf(state.contextCursor) + 1);
    if (index >= order.length) {
      if (auto && state.repeat === 'off') {
        // End of the list: stop and rewind, like a real player.
        audio.pause();
        audio.currentTime = 0;
        updateProgress();
        return;
      }
      if (state.shuffle) state.shuffleOrder = makeShuffleOrder(state.context, null);
      index = nextPlayable(playbackOrder(), 0);
      if (index >= playbackOrder().length) return;
    }
    playTrack(playbackOrder()[index]);
  }

  function playPrevious() {
    if (!state.currentId) return;
    if (loadedId === state.currentId && audio.currentTime > 3) {
      audio.currentTime = 0;
      updateProgress();
      return;
    }
    const order = playbackOrder();
    let index = order.indexOf(state.contextCursor) - 1;
    while (index >= 0 && !canPlayNow(order[index])) index--;
    if (index >= 0) playTrack(order[index]);
    else if (state.repeat === 'all' && order.length) playTrack(order[order.length - 1]);
    else if (loadedId === state.currentId) {
      audio.currentTime = 0;
      updateProgress();
    }
  }

  async function seekTo(seconds) {
    try {
      if (!(await ensureLoaded())) return;
      audio.currentTime = clamp(seconds, 0, currentDuration() || 0);
    } catch (error) {
      handlePlayError(error);
    }
    updateProgress();
  }

  const seekBy = (delta) => {
    if (!state.currentId) return;
    const base = loadedId === state.currentId ? audio.currentTime : 0;
    seekTo(base + delta);
  };

  function setVolume(volume) {
    state.volume = clamp(Math.round(volume * 100) / 100, 0, 1);
    state.muted = state.volume === 0;
    audio.volume = state.volume;
    audio.muted = state.muted;
    updateVolumeUI();
    savePrefs();
  }

  function toggleMute() {
    if (state.muted || state.volume === 0) {
      state.muted = false;
      if (state.volume === 0) state.volume = 0.5;
    } else {
      state.muted = true;
    }
    audio.volume = state.volume;
    audio.muted = state.muted;
    updateVolumeUI();
    savePrefs();
  }

  function toggleShuffle() {
    state.shuffle = !state.shuffle;
    state.shuffleOrder = state.shuffle ? makeShuffleOrder(state.context, state.contextCursor) : [];
    renderPlayer();
    savePrefs();
    toast(state.shuffle ? 'Shuffle on' : 'Shuffle off', 'info', 1800);
  }

  function cycleRepeat() {
    state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
    renderPlayer();
    savePrefs();
    const label = { off: 'Repeat off', all: 'Repeat all', one: 'Repeat one song' }[state.repeat];
    toast(label, 'info', 1800);
  }

  function openNowPlaying() {
    if (!state.currentId || el.nowPlaying.open) return;
    el.nowPlaying.showModal();
    refreshLyricsPanel();
  }

  /* Browser full screen for the player (desktop). */
  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      toast("Full screen isn't available in this browser", 'info');
    }
  }

  function updateFullscreenButton() {
    const on = !!document.fullscreenElement;
    const label = on ? 'Exit full screen' : 'Enter full screen';
    el.npFullscreen.setAttribute('aria-label', label);
    el.npFullscreen.title = label;
    el.npFullscreen.querySelector('use').setAttribute('href', on ? '#i-shrink' : '#i-expand');
  }

  el.npFullscreen.hidden = !document.fullscreenEnabled;
  document.addEventListener('fullscreenchange', updateFullscreenButton);
  // Leaving the player (button, Esc, or code) also leaves full screen.
  el.nowPlaying.addEventListener('close', () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  });

  /* Audio element events */
  audio.addEventListener('play', () => { state.isPlaying = true; renderPlayer(); updateRowStates(); });
  audio.addEventListener('pause', () => { state.isPlaying = false; renderPlayer(); updateRowStates(); });
  audio.addEventListener('timeupdate', updateProgress);
  audio.addEventListener('loadedmetadata', () => {
    // Songs listed from Drive without a stored length learn it the first time they load.
    const track = getTrack(loadedId);
    if (track && !track.duration && Number.isFinite(audio.duration) && audio.duration > 0) {
      track.duration = audio.duration;
      store.putTracks([track]).catch(() => {});
      renderLibrary();
    }
    updateProgress();
  });
  audio.addEventListener('durationchange', updateProgress);
  audio.addEventListener('ended', () => {
    if (state.repeat === 'one') {
      audio.currentTime = 0;
      audio.play().catch(handlePlayError);
    } else {
      playNext({ auto: true });
    }
  });
  audio.addEventListener('error', () => {
    if (!loadedId || !audio.getAttribute('src')) return;
    state.isPlaying = false;
    renderPlayer();
    updateRowStates();
    toast("This song couldn't be played — the file may be damaged", 'error');
  });

  /* =========================================================
     Adding music
     ========================================================= */
  function isSupportedFile(file) {
    return SUPPORTED_EXTENSIONS.has(extensionOf(file.name)) || (file.type || '').startsWith('audio/');
  }

  function showDropzone() {
    el.dropzone.hidden = false;
    el.importPanel.hidden = true;
    el.importFoot.hidden = true;
  }

  function openAddDialog() {
    if (el.nowPlaying.open) el.nowPlaying.close();
    if (!isImporting) showDropzone();
    if (!el.addDialog.open) el.addDialog.showModal();
  }

  function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (isListener()) {
      toast('Only the library owner can add songs.', 'info');
      return;
    }
    if (!el.addDialog.open) openAddDialog();
    importChain = importChain.then(() => importFiles(files)).catch((error) => console.error(error));
  }

  function setImportItem(item, status, note = '') {
    item.className = `import-item is-${status}`;
    const statusIcon = { working: '<span class="spinner"></span>', done: icon('check'), skipped: icon('minus'), error: icon('x') }[status] || '';
    item.querySelector('.import-item__status').innerHTML = statusIcon;
    item.querySelector('.import-item__note').textContent = note;
  }

  async function importFiles(files) {
    isImporting = true;
    el.dropzone.hidden = true;
    el.importPanel.hidden = false;
    el.importFoot.hidden = true;
    el.importTitle.textContent = 'Adding music…';
    el.importBar.style.width = '0%';
    el.importList.innerHTML = files
      .map((file) => `<li class="import-item is-pending"><span class="import-item__status"></span><span class="import-item__name">${escapeHtml(file.name)}</span><span class="import-item__note"></span></li>`)
      .join('');
    const items = Array.from(el.importList.children);

    const counts = { added: 0, duplicate: 0, unsupported: 0, unreadable: 0, storage: 0 };
    const known = new Set(state.tracks.map((t) => t.fingerprint));
    const dateAdded = Date.now();

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const item = items[i];
      el.importCount.textContent = `${i + 1} of ${files.length}`;
      setImportItem(item, 'working');
      item.scrollIntoView({ block: 'nearest' });

      try {
        if (!isSupportedFile(file)) {
          counts.unsupported++;
          setImportItem(item, 'error', 'Unsupported type');
          continue;
        }
        const fingerprint = fingerprintOf(file);
        if (known.has(fingerprint)) {
          counts.duplicate++;
          setImportItem(item, 'skipped', 'Already in library');
          continue;
        }

        let duration;
        try {
          duration = await probeAudio(file);
        } catch {
          counts.unreadable++;
          setImportItem(item, 'error', "Can't be read");
          continue;
        }

        const tags = await readTags(file);
        const artwork = artworkFromTags(tags);

        const track = {
          id: makeId(),
          title: tags.title || titleFromFileName(file.name),
          artist: tags.artist || tags.albumArtist || UNKNOWN_ARTIST,
          album: tags.album || UNKNOWN_ALBUM,
          year: (tags.year || '').slice(0, 4),
          trackNo: (tags.trackNo || '').split('/')[0],
          duration: duration || 0,
          fileName: file.name,
          fileType: file.type || `audio/${extensionOf(file.name)}`,
          fileSize: file.size,
          fingerprint,
          dateAdded,
          batchIndex: i,
          artwork,
        };

        try {
          await store.addTrack(track, file);
        } catch (error) {
          console.error('Saving failed', error);
          counts.storage++;
          setImportItem(item, 'error', error && error.name === 'QuotaExceededError' ? 'Out of space' : 'Not saved');
          if (error && error.name === 'QuotaExceededError') {
            // No point trying the rest; mark them so the user knows why.
            for (let j = i + 1; j < files.length; j++) setImportItem(items[j], 'error', 'Out of space');
            counts.storage += files.length - i - 1;
            break;
          }
          continue;
        }

        known.add(fingerprint);
        state.tracks.push(track);
        counts.added++;
        setImportItem(item, 'done');
        renderLibrary();
      } finally {
        el.importBar.style.width = `${((i + 1) / files.length) * 100}%`;
      }
    }

    isImporting = false;
    el.importBar.style.width = '100%';
    reportImport(counts, files.length);
    scheduleSync();
  }

  function reportImport(counts, total) {
    const problems = counts.duplicate + counts.unsupported + counts.unreadable + counts.storage;

    if (counts.added) {
      toast(counts.added === total ? 'Music added successfully' : `${plural(counts.added, 'song')} added`);
      if (store.persistent && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    }
    if (counts.unsupported) toast(counts.unsupported === 1 ? "This file type isn't supported" : `${counts.unsupported} files aren't a supported type`, 'error');
    if (counts.unreadable) toast(counts.unreadable === 1 ? "A file couldn't be read — it may be damaged" : `${counts.unreadable} files couldn't be read`, 'error');
    if (counts.storage) toast('Your browser ran out of storage space for music', 'error', 5000);
    if (counts.duplicate) toast(counts.duplicate === 1 ? 'That song is already in your library' : `${counts.duplicate} songs were already in your library`, 'info');

    el.importTitle.textContent = counts.added
      ? `Added ${plural(counts.added, 'song')}${problems ? ` · ${problems} skipped` : ''}`
      : 'No new songs added';
    el.importCount.textContent = '';

    if (!problems && el.addDialog.open) {
      setTimeout(() => {
        if (!isImporting && el.addDialog.open) el.addDialog.close();
      }, 900);
    } else {
      el.importFoot.hidden = false;
    }
  }

  /* =========================================================
     Removing music
     ========================================================= */
  function confirmAction({ title, message, confirmLabel, danger = true }) {
    return new Promise((resolve) => {
      el.confirmTitle.textContent = title;
      el.confirmMessage.textContent = message;
      el.confirmOk.textContent = confirmLabel;
      el.confirmOk.className = `btn ${danger ? 'btn--danger' : 'btn--primary'}`;
      el.confirmDialog.returnValue = '';
      el.confirmDialog.addEventListener('close', () => resolve(el.confirmDialog.returnValue === 'confirm'), { once: true });
      el.confirmDialog.showModal();
    });
  }

  async function removeTrack(id) {
    const track = getTrack(id);
    if (!track || isListener()) return;
    const confirmed = await confirmAction({
      title: 'Remove song?',
      message: `Are you sure you want to remove "${track.title}" from your library?${track.driveId && drive.connected ? ' It will also move to the trash in your Google Drive.' : ''}`,
      confirmLabel: 'Remove',
    });
    if (!confirmed) return;

    try {
      await store.removeTrack(id);
    } catch (error) {
      console.error(error);
      toast("Couldn't remove the song. Please try again.", 'error');
      return;
    }

    forgetTracks([id]);
    pruneFromPlaylists([id]);
    if (track.driveId && drive.connected) {
      drive.pendingDeletes.push(track.driveId);
      saveDrivePrefs();
    }
    renderLibrary();
    renderPlayer();
    savePrefs();
    toast('Song removed');
    requestOwnerSync();
  }

  /** Drop songs from in-memory state (storage is handled by the caller). */
  function forgetTracks(ids) {
    const gone = new Set(ids);
    if (!gone.size) return;
    // Keep "next" sensible: move the cursor back to the nearest surviving song.
    if (gone.has(state.contextCursor)) {
      const order = playbackOrder();
      let i = order.indexOf(state.contextCursor);
      while (i >= 0 && gone.has(order[i])) i--;
      state.contextCursor = order[i] ?? null;
    }
    const keep = (list) => list.filter((id) => !gone.has(id));
    state.tracks = state.tracks.filter((t) => !gone.has(t.id));
    state.context = keep(state.context);
    state.shuffleOrder = keep(state.shuffleOrder);
    state.queue = keep(state.queue);
    if (gone.has(state.currentId)) {
      releaseAudio();
      state.currentId = null;
      state.isPlaying = false;
      if (el.nowPlaying.open) el.nowPlaying.close();
    }
    gone.forEach(revokeArtwork);
  }

  async function clearLibrary() {
    const count = state.tracks.length;
    if (!count || isListener()) return;
    const confirmed = await confirmAction({
      title: 'Clear your library?',
      message: drive.connected
        ? `This removes all ${plural(count, 'song')} from this device and moves them to the trash in your Google Drive.`
        : `This removes all ${plural(count, 'song')} stored in this browser. This can't be undone.`,
      confirmLabel: 'Clear Library',
    });
    if (!confirmed) return;

    try {
      await store.clear();
    } catch (error) {
      console.error(error);
      toast("Couldn't clear the library. Please try again.", 'error');
      return;
    }

    pruneFromPlaylists(state.tracks.map((t) => t.id));
    if (drive.connected) {
      drive.pendingDeletes.push(...state.tracks.filter((t) => t.driveId).map((t) => t.driveId));
      saveDrivePrefs();
    }
    releaseAudio();
    Array.from(artworkUrls.keys()).forEach(revokeArtwork);
    Object.assign(state, { tracks: [], currentId: null, contextCursor: null, context: [], shuffleOrder: [], queue: [], isPlaying: false });
    if (el.nowPlaying.open) el.nowPlaying.close();
    renderLibrary();
    renderPlayer();
    savePrefs();
    toast('Library cleared');
    requestOwnerSync();
  }

  /* =========================================================
     Song details
     ========================================================= */
  function showDetails(id) {
    const t = getTrack(id);
    if (!t) return;
    const rows = [
      ['Artist', t.artist],
      ['Album', t.album],
      t.year && ['Year', t.year],
      t.trackNo && ['Track', t.trackNo],
      ['Duration', formatTime(t.duration)],
      ['File name', t.fileName],
      ['Format', `${extensionOf(t.fileName).toUpperCase() || '—'} · ${t.fileType}`],
      ['Size', formatBytes(t.fileSize)],
      ['Stored', t.remoteOnly ? 'Google Drive (downloads when played)' : t.driveId ? 'This device and Google Drive' : 'This device only'],
      ['Added', new Date(t.dateAdded).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })],
    ].filter(Boolean);

    el.detailsBody.innerHTML = `
      <div class="details__hero">
        <span class="cover cover--lg">${coverMarkup(t)}</span>
        <div>
          <p class="details__title">${escapeHtml(t.title)}</p>
          <p class="details__artist">${escapeHtml(t.artist)}</p>
        </div>
      </div>
      <dl class="details__list">
        ${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${escapeHtml(v)}</dd></div>`).join('')}
      </dl>`;
    el.detailsDialog.showModal();
  }

  /* =========================================================
     Context menu
     ========================================================= */
  let menuTrackId = null;
  let menuAnchor = null;
  let menuOpenedAt = 0;

  function openMenu(id, anchor, point) {
    closeMenu(false);
    menuTrackId = id;
    menuAnchor = anchor || null;

    const isActive = id === state.currentId && state.isPlaying;
    const playItem = el.menu.querySelector('[data-cmd="play"]');
    playItem.querySelector('span').textContent = isActive ? 'Pause' : 'Play';
    playItem.querySelector('use').setAttribute('href', isActive ? '#i-pause' : '#i-play');

    el.menu.querySelector('[data-cmd="remove-from-playlist"]').hidden = resolveRoute().view !== 'playlist';
    menuOpenedAt = performance.now();
    el.menu.hidden = false;
    const { offsetWidth: w, offsetHeight: h } = el.menu;
    const bottomLimit = window.innerHeight - (el.player.classList.contains('is-idle') ? 8 : el.player.offsetHeight + 16);
    let x;
    let y;
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      x = rect.right - w;
      y = rect.bottom + 4;
      if (y + h > bottomLimit) y = rect.top - h - 4;
      anchor.setAttribute('aria-expanded', 'true');
    } else {
      x = point.x;
      y = point.y;
      if (y + h > bottomLimit) y = point.y - h;
    }
    el.menu.style.left = `${clamp(x, 8, window.innerWidth - w - 8)}px`;
    el.menu.style.top = `${clamp(y, 8, window.innerHeight - h - 8)}px`;
    el.menu.querySelector('.menu__item').focus();
  }

  function closeMenu(restoreFocus = true) {
    if (el.menu.hidden) return;
    el.menu.hidden = true;
    if (menuAnchor) {
      menuAnchor.setAttribute('aria-expanded', 'false');
      if (restoreFocus && document.contains(menuAnchor)) menuAnchor.focus();
    }
    menuAnchor = null;
  }

  function runMenuCommand(cmd) {
    const id = menuTrackId;
    closeMenu(!['remove', 'details', 'add-to-playlist'].includes(cmd));
    if (!getTrack(id)) return;
    switch (cmd) {
      case 'play':
        if (id === state.currentId) togglePlay();
        else playFromView(id);
        break;
      case 'queue':
        if (!state.currentId) {
          playFromView(id);
        } else {
          state.queue.push(id);
          toast(`Added "${getTrack(id).title}" to queue`, 'info');
        }
        break;
      case 'details':
        showDetails(id);
        break;
      case 'add-to-playlist':
        openAddToPlaylist([id]);
        break;
      case 'remove-from-playlist': {
        const route = resolveRoute();
        if (route.view === 'playlist') removeFromPlaylist(route.playlist.id, id);
        break;
      }
      case 'remove':
        removeTrack(id);
        break;
    }
  }

  el.menu.addEventListener('click', (event) => {
    const item = event.target.closest('[data-cmd]');
    if (item) runMenuCommand(item.dataset.cmd);
  });

  el.menu.addEventListener('keydown', (event) => {
    const items = $$('.menu__item', el.menu).filter((item) => item.offsetParent !== null); // skip hidden items
    const index = items.indexOf(document.activeElement);
    const focusAt = (i) => items[(i + items.length) % items.length].focus();
    if (event.key === 'ArrowDown') { event.preventDefault(); focusAt(index + 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); focusAt(index - 1); }
    else if (event.key === 'Home') { event.preventDefault(); focusAt(0); }
    else if (event.key === 'End') { event.preventDefault(); focusAt(items.length - 1); }
    else if (event.key === 'Escape') { event.preventDefault(); closeMenu(); }
    else if (event.key === 'Tab') closeMenu(false);
  });

  document.addEventListener('pointerdown', (event) => {
    if (!el.menu.hidden && !el.menu.contains(event.target) && !event.target.closest('[data-row="menu"]')) closeMenu(false);
  });
  window.addEventListener('resize', () => closeMenu(false));
  // Scrolling closes the menu, except for the scroll that may still be settling as it opens
  // (e.g. a row just scrolled into view, or touch momentum).
  window.addEventListener('scroll', () => {
    if (performance.now() - menuOpenedAt > 250) closeMenu(false);
  }, { passive: true });

  /* =========================================================
     Google Drive sync
     Songs live as individual files in a "BaterboniaPlay" folder in the
     user's own Drive. Each file carries its song details as properties,
     so devices never overwrite a shared index. IndexedDB stays the local
     copy: songs from other devices download the first time they're played.
     ========================================================= */
  const drive = { connected: false, email: '', folderId: null, lastSync: 0, pendingDeletes: [] };
  const sync = { running: false, progress: '', error: '', rerun: false };
  let tokenClient = null;
  let accessToken = null;
  let tokenExpiry = 0;
  let tokenWaiters = [];

  const isHostedPage = () => location.protocol === 'https:' || location.protocol === 'http:';
  const driveAvailable = () => !!GOOGLE_CLIENT_ID && isHostedPage();
  const hasValidToken = () => !!accessToken && Date.now() < tokenExpiry - 60000;
  const publicLibrary = () => !!PUBLIC_FOLDER_ID && !!GOOGLE_API_KEY;
  /** Listener mode: a shared library is configured and the owner isn't signed in on this device. */
  const isListener = () => publicLibrary() && !drive.connected;

  function loadDrivePrefs() {
    try { Object.assign(drive, JSON.parse(localStorage.getItem(DRIVE_PREFS_KEY) || '{}')); } catch { /* defaults */ }
    if (!Array.isArray(drive.pendingDeletes)) drive.pendingDeletes = [];
    // The access token is kept for this tab only, so a page refresh doesn't force a new sign-in.
    try {
      const saved = JSON.parse(sessionStorage.getItem(DRIVE_TOKEN_KEY) || 'null');
      if (saved && saved.expiry > Date.now() + 60000) {
        accessToken = saved.token;
        tokenExpiry = saved.expiry;
      }
    } catch { /* no saved token */ }
  }

  function saveDrivePrefs() {
    try { localStorage.setItem(DRIVE_PREFS_KEY, JSON.stringify(drive)); } catch { /* optional */ }
  }

  function initGoogle() {
    if (!driveAvailable()) return;
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = () => {
      try {
        tokenClient = google.accounts.oauth2.initTokenClient({
          client_id: GOOGLE_CLIENT_ID,
          scope: DRIVE_SCOPE,
          callback: handleTokenResponse,
          error_callback: handleTokenError,
        });
      } catch (error) {
        console.error('Google sign-in could not start', error);
      }
    };
    script.onerror = () => console.warn('Google sign-in script could not load');
    document.head.append(script);
  }

  function settleTokenWaiters(error) {
    const waiters = tokenWaiters;
    tokenWaiters = [];
    waiters.forEach(({ resolve, reject }) => (error ? reject(error) : resolve(accessToken)));
  }

  function handleTokenResponse(response) {
    if (response.error) {
      settleTokenWaiters(new UserFacingError('Google sign-in was cancelled.'));
      return;
    }
    if (!google.accounts.oauth2.hasGrantedAllScopes(response, DRIVE_SCOPE)) {
      settleTokenWaiters(new UserFacingError(`${APP_NAME} needs permission to use Google Drive. Try again and allow access.`));
      return;
    }
    accessToken = response.access_token;
    tokenExpiry = Date.now() + Number(response.expires_in || 3600) * 1000;
    try {
      sessionStorage.setItem(DRIVE_TOKEN_KEY, JSON.stringify({ token: accessToken, expiry: tokenExpiry }));
    } catch { /* tab-only convenience */ }
    settleTokenWaiters();
  }

  function handleTokenError(error) {
    const messages = {
      popup_failed_to_open: 'Your browser blocked the Google sign-in window. Please try again.',
      popup_closed: 'Google sign-in was closed before it finished.',
    };
    settleTokenWaiters(new UserFacingError(messages[error && error.type] || 'Google sign-in failed. Please try again.'));
  }

  /**
   * Resolve with a valid access token. Browsers only allow the sign-in popup
   * right after a tap, so call this before any other `await` in click handlers.
   */
  function ensureToken() {
    if (hasValidToken()) return Promise.resolve(accessToken);
    if (!driveAvailable()) return Promise.reject(new UserFacingError('Google Drive sync is not set up on this page.'));
    if (!tokenClient) return Promise.reject(new UserFacingError('Google sign-in is still loading. Try again in a moment.'));
    return new Promise((resolve, reject) => {
      tokenWaiters.push({ resolve, reject });
      if (tokenWaiters.length === 1) {
        const options = { prompt: '' };
        if (drive.email) options.login_hint = drive.email;
        tokenClient.requestAccessToken(options);
      }
    });
  }

  /* ---- Connectivity ----
     navigator.onLine misses "Wi-Fi with no internet", so a failed request to Google also counts as offline. */
  let networkDown = false;
  const isOffline = () => !navigator.onLine || networkDown;

  function setNetworkDown(down) {
    if (networkDown === down) return;
    networkDown = down;
    updateOnlineState();
  }

  /** Google is refusing downloads on this network for a while (its anti-bot "automated queries" page). */
  class DriveBlockedError extends UserFacingError {
    constructor() {
      super('Google Drive is temporarily limiting downloads on your network. Try again in a few hours.');
      this.name = 'DriveBlockedError';
    }
  }

  /** Can we reach Google at all? Its connectivity-check address answers an empty 204 when the internet works. */
  async function googleReachable() {
    try {
      await fetch('https://www.gstatic.com/generate_204', { mode: 'no-cors', cache: 'no-store' });
      return true;
    } catch {
      return false;
    }
  }

  /** fetch() that keeps the offline state honest. */
  async function netFetch(url, options) {
    try {
      const response = await fetch(url, options);
      setNetworkDown(false);
      return response;
    } catch (error) {
      // Google's anti-bot page has no CORS header, so the browser reports it exactly like a lost
      // connection. If Google still answers a simple check, the internet is fine: it's a block.
      if (navigator.onLine && (await googleReachable())) throw new DriveBlockedError();
      setNetworkDown(true);
      throw error;
    }
  }

  async function driveError(response) {
    const error = new Error(`Google Drive request failed (${response.status})`);
    error.status = response.status;
    // An HTML page instead of a JSON error is Google's anti-bot "automated queries" page.
    if ((response.headers.get('content-type') || '').includes('text/html')) error.reason = 'blockedPage';
    try {
      const body = await response.json();
      error.reason = body.error?.errors?.[0]?.reason || '';
      if (body.error?.message) error.message = body.error.message;
    } catch { /* non-JSON error body */ }
    return error;
  }

  /** Authenticated fetch with one token refresh and backoff on rate limits / server errors. */
  async function driveFetch(url, options = {}, attempt = 0) {
    const token = await ensureToken();
    const response = await netFetch(url, { ...options, headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` } });
    if (response.ok) return response;
    if (response.status === 401 && attempt === 0) {
      accessToken = null;
      return driveFetch(url, options, attempt + 1);
    }
    const error = await driveError(response);
    const retriable = response.status === 429 || response.status >= 500 || /rateLimitExceeded/.test(error.reason);
    if (retriable && attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 800 * 2 ** attempt));
      return driveFetch(url, options, attempt + 1);
    }
    throw error;
  }

  function driveErrorMessage(error) {
    if (error instanceof UserFacingError) return error.message;
    if (error && error.reason === 'blockedPage') return new DriveBlockedError().message;
    if (error && error.reason === 'storageQuotaExceeded') return 'Your Google Drive is full. Free up space to keep syncing.';
    // Google briefly blocks a shared file after very many downloads in one day.
    if (error && error.reason === 'downloadQuotaExceeded') return 'This song is temporarily unavailable — try again tomorrow.';
    if (error && /insufficient/i.test(error.reason || '')) return `${APP_NAME} lost access to Google Drive. Disconnect and connect again.`;
    if (error instanceof TypeError) return "Can't reach Google Drive. Check your internet connection.";
    return 'Google Drive sync failed. Please try again.';
  }

  /** Read-only request for the shared library, authorised by the API key instead of a sign-in. */
  async function publicFetch(url, attempt = 0) {
    const response = await netFetch(`${url}${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(GOOGLE_API_KEY)}`);
    if (response.ok) return response;
    const error = await driveError(response);
    const retriable = response.status === 429 || response.status >= 500 || /rateLimitExceeded/.test(error.reason);
    if (retriable && attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 800 * 2 ** attempt));
      return publicFetch(url, attempt + 1);
    }
    throw error;
  }

  /** Reads go through the owner's sign-in when present, otherwise through the shared-library key. */
  const driveRead = (url) =>
    drive.connected && (hasValidToken() || !publicLibrary()) ? driveFetch(url) : publicFetch(url);

  async function runPool(items, limit, worker) {
    let next = 0;
    const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await worker(items[next++]);
    });
    await Promise.all(lanes);
  }

  /* ---- Song details stored on each Drive file ---- */
  const utf8Encoder = new TextEncoder();

  /** Drive caps each appProperty at 124 bytes (key + value, UTF-8). */
  function fitProperty(key, value) {
    const chars = Array.from(String(value ?? ''));
    while (chars.length && utf8Encoder.encode(key + chars.join('')).length > 124) chars.pop();
    return chars.join('');
  }

  function driveProperties(t) {
    const raw = {
      tid: t.id, t: t.title, ar: t.artist, al: t.album, y: t.year, n: t.trackNo,
      d: (t.duration || 0).toFixed(2), da: t.dateAdded, bi: t.batchIndex || 0, fp: t.fingerprint, ly: t.lyricsId,
    };
    return Object.fromEntries(
      Object.entries(raw)
        .map(([key, value]) => [key, fitProperty(key, value)])
        .filter(([, value]) => value !== ''),
    );
  }

  /**
   * Song details on a Drive file. They live in public `properties` (readable by shared-library
   * listeners); early uploads used app-private `appProperties`, which listeners can't see.
   */
  const fileProps = (file) => ({ ...(file.appProperties || {}), ...(file.properties || {}) });

  function trackFromDriveFile(file) {
    const p = fileProps(file);
    return {
      id: p.tid && !getTrack(p.tid) ? p.tid : makeId(),
      title: p.t || titleFromFileName(file.name),
      artist: p.ar || UNKNOWN_ARTIST,
      album: p.al || UNKNOWN_ALBUM,
      year: p.y || '',
      trackNo: p.n || '',
      duration: Number(p.d) || 0,
      fileName: file.name,
      fileType: file.mimeType,
      fileSize: Number(file.size) || 0,
      fingerprint: p.fp || `${file.name.toLowerCase()}|${file.size}`,
      dateAdded: Number(p.da) || Date.parse(file.createdTime) || Date.now(),
      batchIndex: Number(p.bi) || 0,
      artwork: null,
      driveId: file.id,
      remoteOnly: true,
      lyricsId: p.ly || '',
    };
  }

  /* ---- Drive operations ---- */
  async function ensureDriveFolder() {
    const params = new URLSearchParams({
      q: `mimeType='${DRIVE_FOLDER_MIME}' and appProperties has { key='baterbonia' and value='library' } and trashed=false`,
      fields: 'files(id)',
      orderBy: 'createdTime',
      pageSize: '10',
      spaces: 'drive',
    });
    const found = (await (await driveFetch(`${DRIVE_API}/files?${params}`)).json()).files || [];
    let folderId = found[0] && found[0].id;
    if (PUBLIC_FOLDER_ID) {
      // With a shared library, only the Google account that owns that folder can manage it.
      if (!found.some((f) => f.id === PUBLIC_FOLDER_ID)) {
        throw new UserFacingError("This Google account doesn't own the shared library. You can still listen without signing in.");
      }
      folderId = PUBLIC_FOLDER_ID;
    }
    if (!folderId) {
      const created = await driveFetch(`${DRIVE_API}/files?fields=id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: DRIVE_FOLDER_NAME, mimeType: DRIVE_FOLDER_MIME, appProperties: { baterbonia: 'library' } }),
      });
      folderId = (await created.json()).id;
    }
    // The folder was deleted in Drive: forget old links so songs on this device upload again.
    if (drive.folderId && drive.folderId !== folderId) await unlinkAllTracks();
    drive.folderId = folderId;
    saveDrivePrefs();
    return folderId;
  }

  async function listDriveFiles(folderId) {
    const files = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({
        q: `'${folderId}' in parents and trashed=false`,
        fields: 'nextPageToken,files(id,name,mimeType,size,createdTime,properties,appProperties)',
        pageSize: '1000',
        spaces: 'drive',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const body = await (await driveRead(`${DRIVE_API}/files?${params}`)).json();
      files.push(...(body.files || []));
      pageToken = body.nextPageToken || '';
    } while (pageToken);
    return files.filter((file) => file.mimeType !== DRIVE_FOLDER_MIME);
  }

  async function uploadToDrive(track, blob, folderId) {
    const metadata = {
      name: track.fileName,
      parents: [folderId],
      mimeType: track.fileType || blob.type || 'application/octet-stream',
      properties: driveProperties(track),
    };
    // Resumable upload handles large files; fall back to one multipart request if needed.
    const init = await driveFetch(`${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': metadata.mimeType },
      body: JSON.stringify(metadata),
    });
    const sessionUrl = init.headers.get('Location');
    if (sessionUrl) {
      const response = await netFetch(sessionUrl, { method: 'PUT', headers: { 'Content-Type': metadata.mimeType }, body: blob });
      if (!response.ok) throw await driveError(response);
      return (await response.json()).id;
    }
    const { body, contentType } = multipartBody(metadata, blob);
    const response = await driveFetch(`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body,
    });
    return (await response.json()).id;
  }

  /** One-request Drive upload body: JSON metadata + file content. */
  function multipartBody(metadata, blob) {
    const boundary = `bbp${Math.random().toString(36).slice(2)}`;
    return {
      contentType: `multipart/related; boundary=${boundary}`,
      body: new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
        `--${boundary}\r\nContent-Type: ${metadata.mimeType}\r\n\r\n`,
        blob,
        `\r\n--${boundary}--`,
      ]),
    };
  }

  /** Move to Drive's trash (recoverable for 30 days) rather than deleting outright. */
  async function trashDriveFile(fileId) {
    try {
      await driveFetch(`${DRIVE_API}/files/${fileId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: true }),
      });
    } catch (error) {
      if (error.status !== 404) throw error; // already gone is fine
    }
  }

  async function fetchTrackBlob(track) {
    if (!navigator.onLine) throw new UserFacingError("You're offline — this song isn't downloaded on this device yet.");
    try {
      const response = await driveRead(`${DRIVE_API}/files/${track.driveId}?alt=media`);
      return await response.blob();
    } catch (error) {
      if (error instanceof DriveBlockedError || error.reason === 'blockedPage') throw new DriveBlockedError();
      if (error.status === 404) throw new UserFacingError('This song is no longer in your Google Drive.');
      throw new UserFacingError(driveErrorMessage(error));
    }
  }

  /** Save a downloaded song on this device so it plays without internet. */
  async function keepTrackOffline(track, blob) {
    if (!getTrack(track.id)) return; // removed while downloading
    const artwork = artworkFromTags(await readTags(blob)); // embedded cover art shows here too
    await store.addTrack({ ...track, artwork, remoteOnly: false }, blob);
    track.artwork = artwork;
    track.remoteOnly = false;
    revokeArtwork(track.id);
  }

  async function downloadFromDrive(id) {
    const track = getTrack(id);
    if (!track || !track.driveId) throw new UserFacingError("This song's file is missing.");
    if (!drive.connected && !publicLibrary()) throw new UserFacingError('Connect Google Drive to play this song on this device.');

    state.downloadingId = id;
    renderPlayer();
    try {
      const blob = await fetchTrackBlob(track);
      try {
        await keepTrackOffline(track, blob);
      } catch (error) {
        console.error('Could not keep downloaded song', error);
        toast('Not enough space on this device to keep this song offline', 'info');
      }
      renderLibrary();
      return blob;
    } finally {
      if (state.downloadingId === id) state.downloadingId = null;
      renderPlayer();
    }
  }

  /** Forget every Drive link on this device (songs already downloaded stay). */
  async function unlinkAllTracks() {
    const remoteOnly = state.tracks.filter((t) => t.remoteOnly).map((t) => t.id);
    for (const id of remoteOnly) await store.removeTrack(id);
    forgetTracks(remoteOnly);
    const linked = state.tracks.filter((t) => t.driveId);
    linked.forEach((t) => { delete t.driveId; });
    if (linked.length) await store.putTracks(linked);
    drive.pendingDeletes = [];
  }

  /* ---- Sync ---- */
  function setSyncProgress(text) {
    sync.progress = text;
    renderSyncUI();
  }

  async function syncNow() {
    if (!drive.connected || sync.running || !navigator.onLine) return;
    const tokenReady = ensureToken(); // first, so a sign-in popup still counts as part of the tap
    sync.running = true;
    sync.error = '';
    setSyncProgress('Connecting to Google Drive…');
    const summary = { added: 0, removed: 0, uploaded: 0 };

    try {
      await tokenReady;
      const folderId = await ensureDriveFolder();

      // 1. Deletions made on this device.
      if (drive.pendingDeletes.length) {
        setSyncProgress('Removing deleted songs…');
        await runPool(drive.pendingDeletes.slice(), 4, async (fileId) => {
          await trashDriveFile(fileId);
          drive.pendingDeletes = drive.pendingDeletes.filter((x) => x !== fileId);
          saveDrivePrefs();
        });
      }

      // 2. Compare with what's in Drive.
      setSyncProgress('Checking your Drive…');
      let remote = (await listDriveFiles(folderId)).filter((f) => !drive.pendingDeletes.includes(f.id));

      // Two devices can upload the same file before seeing each other. Keep the oldest copy,
      // point local songs at it, and trash the rest — every device picks the same keeper.
      const keepers = new Map();
      const byAge = [...remote].sort((a, b) => (a.createdTime || '').localeCompare(b.createdTime || '') || a.id.localeCompare(b.id));
      for (const f of byAge) {
        const fp = fileProps(f).fp;
        if (fp && !keepers.has(fp)) keepers.set(fp, f);
      }
      const duplicates = remote.filter((f) => fileProps(f).fp && keepers.get(fileProps(f).fp) !== f);
      const relinked = [];
      const redundant = [];
      if (duplicates.length) {
        const keeperOf = new Map(duplicates.map((f) => [f.id, keepers.get(fileProps(f).fp)]));
        for (const t of state.tracks) {
          const keeper = keeperOf.get(t.driveId);
          if (!keeper) continue;
          if (state.tracks.some((other) => other !== t && other.driveId === keeper.id)) redundant.push(t.id);
          else {
            t.driveId = keeper.id;
            relinked.push(t);
          }
        }
        await runPool(duplicates, 4, (f) => trashDriveFile(f.id));
        const duplicateIds = new Set(duplicates.map((f) => f.id));
        remote = remote.filter((f) => !duplicateIds.has(f.id));
      }

      // Copy app-private details from early uploads into public properties so listeners see them.
      const privateOnly = remote.filter((f) => f.appProperties && f.appProperties.t && !(f.properties && f.properties.t));
      if (privateOnly.length) {
        setSyncProgress(`Sharing song details (${privateOnly.length})…`);
        await runPool(privateOnly, 4, async (f) => {
          await driveFetch(`${DRIVE_API}/files/${f.id}?fields=id`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ properties: f.appProperties }),
          });
          f.properties = { ...f.appProperties };
        });
      }

      const remoteIds = new Set(remote.map((f) => f.id));
      const claimed = new Set();
      const removedElsewhere = [];
      const remoteById = new Map(remote.map((f) => [f.id, f]));
      for (const t of state.tracks) {
        if (!t.driveId) continue;
        if (!remoteIds.has(t.driveId)) {
          removedElsewhere.push(t.id);
          continue;
        }
        claimed.add(t.driveId);
        // Lyrics chosen on another owner device.
        const remoteLyrics = fileProps(remoteById.get(t.driveId)).ly || '';
        if (!t.lyricsDirty && (t.lyricsId || '') !== remoteLyrics) {
          t.lyricsId = remoteLyrics;
          relinked.push(t);
        }
      }

      // Link unsynced songs to an existing Drive copy (same song, or the same file added on another device).
      const byTrackId = new Map();
      const byFingerprint = new Map();
      for (const f of remote) {
        if (claimed.has(f.id)) continue;
        const p = fileProps(f);
        if (p.tid) byTrackId.set(p.tid, f);
        if (p.fp && !byFingerprint.has(p.fp)) byFingerprint.set(p.fp, f);
      }
      for (const t of state.tracks) {
        if (t.driveId) continue;
        const match = [byTrackId.get(t.id), byFingerprint.get(t.fingerprint)].find((f) => f && !claimed.has(f.id));
        if (match) {
          t.driveId = match.id;
          claimed.add(match.id);
          relinked.push(t);
        }
      }

      const added = remote.filter((f) => !claimed.has(f.id)).map(trackFromDriveFile);

      const dropped = [...removedElsewhere, ...redundant];
      for (const id of dropped) await store.removeTrack(id);
      forgetTracks(dropped);
      if (relinked.length || added.length) await store.putTracks([...relinked, ...added]);
      state.tracks.push(...added);
      summary.added = added.length;
      summary.removed = removedElsewhere.length;
      renderLibrary();
      renderPlayer();

      // 3. Upload songs that only exist on this device.
      const toUpload = state.tracks.filter((t) => !t.driveId && !t.remoteOnly);
      if (toUpload.length) setSyncProgress(`Uploading 0 of ${toUpload.length}…`);
      await runPool(toUpload, 2, async (track) => {
        if (!getTrack(track.id)) return;
        const blob = await store.getFile(track.id);
        if (!blob) return;
        const fileId = await uploadToDrive(track, blob, folderId);
        if (!getTrack(track.id)) {
          await trashDriveFile(fileId); // removed while uploading
          return;
        }
        track.driveId = fileId;
        await store.putTracks([track]);
        summary.uploaded++;
        setSyncProgress(`Uploading ${summary.uploaded} of ${toUpload.length}…`);
      });

      const lyricsFixes = state.tracks.filter((t) => t.lyricsDirty && t.driveId);
      if (lyricsFixes.length) setSyncProgress('Saving lyrics choices…');
      await runPool(lyricsFixes, 4, async (t) => {
        await driveFetch(`${DRIVE_API}/files/${t.driveId}?fields=id`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ properties: { ly: t.lyricsId || null } }),
        });
        t.lyricsDirty = false;
        await store.putTracks([t]);
      });

      setSyncProgress('Syncing playlists…');
      await syncPlaylists(folderId);

      drive.lastSync = Date.now();
      saveDrivePrefs();
    } catch (error) {
      console.error('Sync failed', error);
      if (!isOffline()) {
        sync.error = driveErrorMessage(error);
        toast(sync.error, 'error', 5000);
      }
    } finally {
      sync.running = false;
      sync.progress = '';
      renderLibrary();
      renderSyncUI();
    }

    const notes = [];
    if (summary.uploaded) notes.push(`${plural(summary.uploaded, 'song')} backed up`);
    if (summary.added) notes.push(`${plural(summary.added, 'new song')} from your other devices`);
    if (summary.removed) notes.push(`${plural(summary.removed, 'song')} removed on another device`);
    if (notes.length) toast(notes.join(' · '), 'info');

    if (sync.rerun) {
      sync.rerun = false;
      if (!sync.error) syncNow();
    }
  }

  /**
   * An owner change that must reach Drive (playlist edit, lyrics fix, removal). Call it from the
   * tap that made the change: if the 1-hour Google sign-in has expired it is renewed on the spot
   * (browsers only allow the sign-in popup right after a tap). Without this, the change would sit
   * on this device waiting for "Sync now", and other devices would never see it.
   */
  function requestOwnerSync() {
    if (!drive.connected) {
      renderSyncUI();
      return;
    }
    if (hasValidToken()) {
      scheduleSync();
      return;
    }
    ensureToken()
      .then(() => scheduleSync())
      .catch((error) => {
        renderSyncUI();
        toast(`${driveErrorMessage(error)} Your change is saved on this device — tap the cloud icon to sync it.`, 'info', 6000);
      });
  }

  /** Sync in the background when it can run without a sign-in popup. */
  function scheduleSync() {
    if (!drive.connected) return renderSyncUI();
    if (sync.running) {
      sync.rerun = true;
      return;
    }
    if (hasValidToken()) syncNow();
    else renderSyncUI();
  }

  async function connectDrive() {
    if (!driveAvailable()) return;
    const tokenReady = ensureToken(); // must run inside the tap
    try {
      await tokenReady;
      const about = await (await driveFetch(`${DRIVE_API}/about?fields=user(emailAddress)`)).json();
      if (PUBLIC_FOLDER_ID) await ensureDriveFolder(); // owner check before leaving listener mode
      drive.connected = true;
      drive.email = (about.user && about.user.emailAddress) || '';
      saveDrivePrefs();
      toast('Connected to Google Drive');
      await syncNow();
    } catch (error) {
      toast(driveErrorMessage(error), 'error');
    }
    renderSyncUI();
  }

  async function disconnectDrive() {
    const confirmed = await confirmAction({
      title: 'Disconnect Google Drive?',
      message: publicLibrary()
        ? "You'll keep listening to the shared library. Sign in again to add or remove songs."
        : "Your songs stay safe in Google Drive. Songs that aren't downloaded to this device will be hidden here until you connect again.",
      confirmLabel: 'Disconnect',
    });
    if (!confirmed) return;
    if (accessToken && window.google && google.accounts) {
      try { google.accounts.oauth2.revoke(accessToken, () => {}); } catch { /* best effort */ }
    }
    accessToken = null;
    tokenExpiry = 0;
    try { sessionStorage.removeItem(DRIVE_TOKEN_KEY); } catch { /* ignore */ }
    // With a shared library the links stay valid: this device simply becomes a listener.
    if (!publicLibrary()) {
      try {
        await unlinkAllTracks();
      } catch (error) {
        console.error(error);
      }
    }
    if (publicLibrary()) {
      // This device becomes a listener: don't leave private playlists on it.
      playlists.items = playlists.items.filter((p) => p.visibility === 'public');
      playlists.dirty = false;
      savePlaylistsLocal();
    }
    Object.assign(drive, { connected: false, email: '', folderId: null, lastSync: 0, pendingDeletes: [] });
    saveDrivePrefs();
    renderLibrary();
    renderPlayer();
    renderSyncUI();
    toast('Google Drive disconnected');
    if (isListener()) refreshSharedLibrary();
  }

  /** Listener mode: mirror the shared folder (no uploads, no deletions). */
  async function refreshSharedLibrary() {
    if (!isListener() || sync.running || !navigator.onLine) return;
    sync.running = true;
    sync.error = '';
    setSyncProgress('Loading the shared library…');
    try {
      const remote = await listDriveFiles(PUBLIC_FOLDER_ID);
      const remoteIds = new Set(remote.map((f) => f.id));
      const known = new Set(state.tracks.map((t) => t.driveId).filter(Boolean));
      const gone = state.tracks.filter((t) => t.driveId && !remoteIds.has(t.driveId)).map((t) => t.id);
      const added = remote.filter((f) => !known.has(f.id)).map(trackFromDriveFile);

      // Pick up details the owner shared or changed since this device last looked.
      const byDriveId = new Map(remote.map((f) => [f.id, f]));
      const fields = ['title', 'artist', 'album', 'year', 'trackNo', 'duration', 'lyricsId'];
      const updated = [];
      for (const t of state.tracks) {
        const f = t.driveId && byDriveId.get(t.driveId);
        if (!f || !fileProps(f).t) continue;
        const fresh = trackFromDriveFile(f);
        if (!fresh.duration) fresh.duration = t.duration;
        if (fields.some((k) => t[k] !== fresh[k])) {
          fields.forEach((k) => { t[k] = fresh[k]; });
          updated.push(t);
        }
      }

      for (const id of gone) await store.removeTrack(id);
      forgetTracks(gone);
      if (added.length || updated.length) await store.putTracks([...added, ...updated]);
      state.tracks.push(...added);
      try {
        await pullPublicPlaylists();
      } catch (error) {
        console.warn('Playlists unavailable', error); // songs still work
      }
      drive.lastSync = Date.now();
      saveDrivePrefs();
    } catch (error) {
      console.error('Loading shared library failed', error);
      if (isOffline()) return; // offline: keep showing what's on this device, quietly
      sync.error = error.status === 403 || error.status === 404
        ? "The shared library isn't available right now."
        : driveErrorMessage(error);
      toast(sync.error, 'error', 5000);
    } finally {
      sync.running = false;
      sync.progress = '';
      renderLibrary();
      renderPlayer();
      renderSyncUI();
    }
  }

  /* ---- Download all (offline) ---- */
  const bulk = { running: false, done: 0, total: 0, cancelled: false };
  const BULK_DOWNLOAD_PAUSE_MS = 700;
  const pendingDownloads = () => state.tracks.filter((t) => t.remoteOnly && t.driveId);

  /** Update one row in place after its song is downloaded (no full re-render per song). */
  function markRowDownloaded(track) {
    const row = el.rows.querySelector(`[data-id="${CSS.escape(track.id)}"]`);
    if (!row) return;
    row.classList.remove('is-remote');
    row.querySelector('.track__badge')?.remove();
    const cover = row.querySelector('.track__main .cover');
    if (cover) cover.innerHTML = coverMarkup(track);
  }

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const LYRICS_BULK_PAUSE_MS = 250; // be gentle with the free lyrics service

  /** What this device still needs for offline: songs not downloaded, and songs whose lyrics were never saved. */
  function offlineGaps() {
    const audio = pendingDownloads();
    const lyrics = state.tracks.filter((t) => !lyricsCache.has(t.id));
    const all = state.tracks.filter((t) => (t.remoteOnly && t.driveId) || !lyricsCache.has(t.id));
    return { audio, lyrics, all };
  }

  async function downloadAll() {
    const gaps = offlineGaps();
    const todo = gaps.all;
    if (!todo.length || bulk.running) return;
    if (isOffline()) {
      toast("You're offline. Connect to the internet to download songs.", 'error');
      return;
    }
    const bytes = gaps.audio.reduce((sum, t) => sum + (t.fileSize || 0), 0);
    let space = '';
    if (gaps.audio.length) {
      try {
        const { quota = 0, usage = 0 } = await navigator.storage.estimate();
        if (quota) {
          const free = quota - usage;
          space = free < bytes * 1.05
            ? ` Only about ${formatBytes(free)} is free for this site, so some songs may not fit.`
            : ` About ${formatBytes(free)} is free for this site.`;
        }
      } catch { /* estimate is optional */ }
    }
    const what = [];
    if (gaps.audio.length) what.push(`${plural(gaps.audio.length, 'song')} (${formatBytes(bytes)})`);
    if (gaps.lyrics.length) what.push(`lyrics for ${plural(gaps.lyrics.length, 'song')}`);
    const confirmed = await confirmAction({
      title: gaps.audio.length ? 'Download all songs?' : 'Save all lyrics?',
      message: `This saves ${what.join(' and ')} on this device so they work without internet. Wi-Fi is recommended.${space}`,
      confirmLabel: 'Download',
      danger: false,
    });
    if (!confirmed) return;
    // Ask the browser not to clear this storage when the device runs low on space.
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

    Object.assign(bulk, { running: true, done: 0, total: todo.length, cancelled: false });
    renderSyncUI();
    let failed = 0;
    let lyricsMissed = 0;
    let stopReason = '';
    // One song at a time with a short pause: hundreds of rapid downloads from one network is
    // exactly what trips Google's anti-bot block.
    await runPool(todo, 1, async (track) => {
      if (bulk.cancelled || stopReason || !getTrack(track.id)) return;
      if (track.remoteOnly && track.driveId) {
        try {
          await keepTrackOffline(track, await fetchTrackBlob(track));
          markRowDownloaded(track);
          await pause(BULK_DOWNLOAD_PAUSE_MS);
        } catch (error) {
          console.error('Download failed', track.fileName, error);
          if (error instanceof DriveBlockedError) stopReason = error.message;
          else if (error && error.name === 'QuotaExceededError') stopReason = 'This device is out of space. Free up storage to download the rest.';
          else if (isOffline() || /internet|offline/i.test(error.message || '')) stopReason = 'Lost the connection. Tap Download all to continue.';
          else failed++;
          renderSyncUI();
          return;
        }
      }
      // Lyrics ride along (just text). A lyrics hiccup never stops the songs.
      if (!lyricsCache.has(track.id)) {
        try {
          if ((await getLyrics(track)).offline) lyricsMissed++;
        } catch {
          lyricsMissed++;
        }
        await pause(LYRICS_BULK_PAUSE_MS);
      }
      bulk.done++;
      renderSyncUI();
    });

    bulk.running = false;
    renderLibrary();
    renderSyncUI();
    if (bulk.cancelled) toast(`Stopped — ${plural(bulk.done, 'song')} saved`, 'info');
    else if (stopReason) toast(`${plural(bulk.done, 'song')} saved. ${stopReason}`, 'error', 6000);
    else if (failed) toast(`${plural(bulk.done, 'song')} saved · ${failed} couldn't be downloaded`, 'error');
    else if (lyricsMissed) toast(`Songs saved for offline · lyrics couldn't be saved for ${plural(lyricsMissed, 'song')}`, 'info');
    else toast('All set — songs and lyrics work without internet');
  }

  function offlineSectionMarkup() {
    if (bulk.running) {
      const pct = bulk.total ? Math.round((bulk.done / bulk.total) * 100) : 0;
      return `
        <div class="drive-offline">
          <div class="drive-offline__text">
            <p class="drive-offline__title">Saving for offline</p>
            <p class="drive-offline__sub">${bulk.done} of ${plural(bulk.total, 'song')}</p>
          </div>
          <button class="btn" type="button" data-drive="cancel-download">Stop</button>
        </div>
        <div class="import__bar drive-offline__bar" aria-hidden="true"><span style="width:${pct}%"></span></div>`;
    }
    if (!state.tracks.length) return '';
    const gaps = offlineGaps();
    if (!gaps.all.length) {
      return `<p class="drive-offline drive-offline--done">${icon('check')}<span>All ${plural(state.tracks.length, 'song')} play without internet on this device, with lyrics saved.</span></p>`;
    }
    const missing = [];
    if (gaps.audio.length) {
      missing.push(`${plural(gaps.audio.length, 'song')} not downloaded · ${formatBytes(gaps.audio.reduce((sum, t) => sum + (t.fileSize || 0), 0))}`);
    }
    if (gaps.lyrics.length) missing.push(`${plural(gaps.lyrics.length, 'song')} without saved lyrics`);
    return `
      <div class="drive-offline">
        <div class="drive-offline__text">
          <p class="drive-offline__title">Play without internet</p>
          ${missing.map((line) => `<p class="drive-offline__sub">${line}</p>`).join('')}
        </div>
        <button class="btn" type="button" data-drive="download-all" ${isOffline() ? 'disabled' : ''}>${gaps.audio.length ? 'Download all' : 'Save lyrics'}</button>
      </div>`;
  }

  /* ---- Sync UI ---- */
  function relativeTime(timestamp) {
    const minutes = Math.round((Date.now() - timestamp) / 60000);
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    if (minutes < 1) return 'just now';
    if (minutes < 60) return rtf.format(-minutes, 'minute');
    const hours = Math.round(minutes / 60);
    if (hours < 24) return rtf.format(-hours, 'hour');
    return rtf.format(-Math.round(hours / 24), 'day');
  }

  function syncStatus() {
    if (bulk.running) return { state: 'syncing', icon: 'refresh', label: `Downloading ${bulk.done} of ${bulk.total}…` };
    if (isOffline()) return { state: 'offline', icon: 'cloud', label: 'Offline — downloaded songs still play' };
    if (isListener()) {
      if (sync.running) return { state: 'syncing', icon: 'refresh', label: sync.progress || 'Loading…' };
      if (sync.error) return { state: 'error', icon: 'cloud', label: sync.error };
      return { state: 'shared', icon: 'cloud-check', label: drive.lastSync ? `Shared library · updated ${relativeTime(drive.lastSync)}` : 'Shared library' };
    }
    if (!drive.connected) return { state: 'off', icon: 'cloud', label: 'Sync with Google Drive' };
    if (sync.running) return { state: 'syncing', icon: 'refresh', label: sync.progress || 'Syncing…' };
    if (sync.error) return { state: 'error', icon: 'cloud', label: sync.error };
    const pending = state.tracks.filter((t) => !t.driveId).length + drive.pendingDeletes.length + (playlists.dirty ? 1 : 0)
      + state.tracks.filter((t) => t.lyricsDirty).length;
    if (pending) return { state: 'pending', icon: 'cloud-up', label: `${plural(pending, 'change')} waiting to sync` };
    if (!hasValidToken()) {
      return { state: 'stale', icon: 'cloud', label: drive.lastSync ? `Last synced ${relativeTime(drive.lastSync)} — tap to sync` : 'Tap to sync' };
    }
    return { state: 'synced', icon: 'cloud-check', label: `Up to date · synced ${relativeTime(drive.lastSync)}` };
  }

  function renderSyncUI() {
    const listener = isListener();
    document.body.classList.toggle('is-listener', listener);
    document.body.classList.toggle('can-collab', canCollab());
    el.empty.querySelector('.state__title').textContent = listener ? 'No songs yet' : 'Your Library is Empty';
    el.empty.querySelector('.state__text').innerHTML = listener
      ? 'Nothing has been added to this library yet.'
      : 'Add your first song to start building<br>your personal music library.';
    el.empty.querySelector('.state__note').hidden = listener;

    const status = syncStatus();
    el.syncBtn.dataset.state = status.state;
    el.syncBtn.setAttribute('aria-label', `Google Drive: ${status.label}`);
    el.syncBtn.title = status.label;
    el.syncBtn.querySelector('use').setAttribute('href', `#i-${status.icon}`);
    if (el.driveDialog.open) renderDrivePanel();
  }

  function renderDrivePanel() {
    if (isListener()) {
      const status = syncStatus();
      const onDevice = state.tracks.filter((t) => !t.remoteOnly).length;
      el.driveBody.innerHTML = `
        <div class="drive-hero">
          <span class="drive-hero__icon">${icon('cloud-check')}</span>
          <p>You're listening to the shared <strong>${APP_NAME}</strong> library — no sign-in needed. New songs show up every time you open the site.</p>
        </div>
        <p class="drive-status drive-status--${status.state}" role="status">${icon(status.icon)}<span>${escapeHtml(status.label)}</span></p>
        <dl class="drive-stats">
          <div><dt>Songs</dt><dd>${state.tracks.length}</dd></div>
          <div><dt>Downloaded here</dt><dd>${onDevice}</dd></div>
          <div><dt>Not downloaded</dt><dd>${state.tracks.length - onDevice}</dd></div>
        </dl>
        ${offlineSectionMarkup()}`;
      el.driveFoot.className = 'dialog__foot dialog__foot--split';
      el.driveFoot.innerHTML = `
        <button class="btn" type="button" data-drive="connect" ${driveAvailable() ? '' : 'disabled'}>Owner sign-in</button>
        <button class="btn btn--primary" type="button" data-drive="refresh" ${sync.running ? 'disabled' : ''}>${icon('refresh')}<span>Refresh</span></button>`;
      return;
    }
    if (!drive.connected) {
      const notice = !isHostedPage()
        ? 'Sync needs the site to be opened from its web address (for example on Netlify), not as a file on your computer.'
        : !GOOGLE_CLIENT_ID
          ? 'Sync isn’t set up yet: add your Google OAuth Client ID to index.html.'
          : '';
      el.driveBody.innerHTML = `
        <div class="drive-hero">
          <span class="drive-hero__icon">${icon('cloud')}</span>
          <p>Keep your library on every device. Songs are saved to a <strong>${DRIVE_FOLDER_NAME}</strong> folder in your own Google Drive — free with your Google account's storage.</p>
        </div>
        <ul class="drive-points">
          <li>${icon('check')}Sign in once on each device</li>
          <li>${icon('check')}Songs download the first time you play them, then work offline</li>
          <li>${icon('check')}${APP_NAME} can only see the files it creates</li>
        </ul>
        ${notice ? `<p class="drive-note">${escapeHtml(notice)}</p>` : ''}`;
      el.driveFoot.className = 'dialog__foot';
      el.driveFoot.innerHTML = `<button class="btn btn--primary" type="button" data-drive="connect" ${driveAvailable() ? '' : 'disabled'}>${icon('cloud')}<span>Connect Google Drive</span></button>`;
      return;
    }

    const status = syncStatus();
    const inDrive = state.tracks.filter((t) => t.driveId).length;
    const onDevice = state.tracks.filter((t) => !t.remoteOnly).length;
    const waiting = state.tracks.filter((t) => !t.driveId).length;
    el.driveBody.innerHTML = `
      <div class="drive-account">
        <span class="drive-account__avatar" aria-hidden="true">${escapeHtml((drive.email || 'G')[0].toUpperCase())}</span>
        <div>
          <p class="drive-account__email">${escapeHtml(drive.email || 'Google account')}</p>
          <p class="drive-account__sub">Connected · folder “${DRIVE_FOLDER_NAME}”</p>
        </div>
      </div>
      <p class="drive-status drive-status--${status.state}" role="status">${icon(status.icon)}<span>${escapeHtml(status.label)}</span></p>
      <dl class="drive-stats">
        <div><dt>In Google Drive</dt><dd>${inDrive}</dd></div>
        <div><dt>On this device</dt><dd>${onDevice}</dd></div>
        <div><dt>To upload</dt><dd>${waiting}</dd></div>
      </dl>
      ${offlineSectionMarkup()}`;
    el.driveFoot.className = 'dialog__foot dialog__foot--split';
    el.driveFoot.innerHTML = `
      <button class="btn btn--quiet" type="button" data-drive="disconnect">Disconnect</button>
      <button class="btn btn--primary" type="button" data-drive="sync" ${sync.running ? 'disabled' : ''}>${icon('refresh')}<span>Sync now</span></button>`;
  }

  el.syncBtn.addEventListener('click', () => {
    renderDrivePanel();
    el.driveDialog.showModal();
  });

  el.driveDialog.addEventListener('click', (event) => {
    const button = event.target.closest('[data-drive]');
    if (!button || button.disabled) return;
    const action = button.dataset.drive;
    if (action === 'connect') connectDrive();
    else if (action === 'sync') syncNow();
    else if (action === 'disconnect') disconnectDrive();
    else if (action === 'refresh') refreshSharedLibrary();
    else if (action === 'download-all') downloadAll();
    else if (action === 'cancel-download') {
      bulk.cancelled = true;
      button.disabled = true;
    }
  });

  function updateOnlineState() {
    document.body.classList.toggle('is-offline', isOffline());
    renderSyncUI();
  }

  function whenBackOnline() {
    if (isListener()) refreshSharedLibrary();
    else scheduleSync();
  }

  // While Google is unreachable, check every 30 s so the app recovers on its own.
  setInterval(async () => {
    if (!networkDown || !navigator.onLine) return;
    if (await googleReachable()) {
      setNetworkDown(false);
      whenBackOnline();
    }
  }, 30000);
  window.addEventListener('offline', updateOnlineState);
  window.addEventListener('online', () => {
    networkDown = false;
    updateOnlineState();
    whenBackOnline();
  });

  // Keep "synced 5 minutes ago" fresh.
  setInterval(() => { if (drive.connected && !sync.running) renderSyncUI(); }, 60000);

  /* =========================================================
     Playlists
     The owner creates them. Public playlists live in a "Playlists" folder inside
     the shared library folder (listeners can read them); private playlists live
     in a separate, unshared file in the owner's own Drive.
     ========================================================= */
  const PLAYLISTS_KEY = 'baterbonia:playlists:v1';
  const PLAYLIST_FOLDER_NAME = 'Playlists';
  const PUBLIC_PLAYLISTS_FILE = 'public-playlists.json';
  const PRIVATE_PLAYLISTS_FILE = 'BaterboniaPlay private playlists.json';
  // `base` = public song lists as last seen in Drive, to merge friends' edits instead of overwriting them.
  const playlists = { items: [], updatedAt: 0, dirty: false, rev: 0, base: {}, publicFileId: '' };
  let playlistPushTimer = null;
  let editingPlaylistId = null;   // null while creating
  let newPlaylistTrackIds = [];   // songs to put in a playlist created from "Add to Playlist"
  let addToPlaylistIds = [];      // songs shown in the "Add to Playlist" dialog

  const isOwnerUi = () => !isListener();
  /** Friends may add/remove songs in public playlists when a playlist server is configured. */
  const canCollab = () => isListener() && !!PLAYLIST_SERVER;
  const snapshotPublic = () => Object.fromEntries(playlists.items.filter((p) => p.visibility === 'public').map((p) => [p.id, [...p.trackIds]]));

  /**
   * Friends may have changed public song lists (through the playlist server) since this device last
   * looked. Re-apply only what changed here on top of Drive's latest lists, so nobody's edits are lost.
   */
  function mergeFriendEdits(remote) {
    if (!remote || !Array.isArray(remote.playlists)) return;
    const remoteLists = new Map(remote.playlists.map((p) => [p.id, Array.isArray(p.trackIds) ? p.trackIds : []]));
    for (const p of playlists.items) {
      const base = playlists.base[p.id];
      if (p.visibility !== 'public' || !base || !remoteLists.has(p.id)) continue;
      const removedHere = new Set(base.filter((id) => !p.trackIds.includes(id)));
      const merged = remoteLists.get(p.id).filter((id) => !removedHere.has(id));
      for (const id of p.trackIds) if (!base.includes(id) && !merged.includes(id)) merged.push(id);
      p.trackIds = merged;
    }
  }

  function sanitizePlaylist(p) {
    return {
      id: String(p.id || makeId()),
      name: String(p.name || 'Untitled playlist').trim().slice(0, 80) || 'Untitled playlist',
      visibility: p.visibility === 'public' ? 'public' : 'private',
      trackIds: Array.isArray(p.trackIds) ? p.trackIds.filter((id) => typeof id === 'string') : [],
      createdAt: Number(p.createdAt) || Date.now(),
    };
  }

  const newestFirst = (a, b) => b.createdAt - a.createdAt;

  function loadPlaylists() {
    try {
      const saved = JSON.parse(localStorage.getItem(PLAYLISTS_KEY) || 'null');
      if (!saved) return;
      playlists.items = (saved.items || []).map(sanitizePlaylist);
      playlists.updatedAt = Number(saved.updatedAt) || 0;
      playlists.dirty = !!saved.dirty;
      playlists.base = saved.base && typeof saved.base === 'object' ? saved.base : {};
      playlists.publicFileId = typeof saved.publicFileId === 'string' ? saved.publicFileId : '';
    } catch { /* start empty */ }
  }

  function savePlaylistsLocal() {
    try {
      localStorage.setItem(PLAYLISTS_KEY, JSON.stringify({ items: playlists.items, updatedAt: playlists.updatedAt, dirty: playlists.dirty, base: playlists.base, publicFileId: playlists.publicFileId }));
    } catch { /* storage full or blocked */ }
  }

  /** Listeners only ever see public playlists. */
  const visiblePlaylists = () => (isListener() ? playlists.items.filter((p) => p.visibility === 'public') : playlists.items);
  const trackIndex = () => new Map(state.tracks.map((t) => [t.id, t]));
  const playlistTracks = (playlist, index = trackIndex()) => playlist.trackIds.map((id) => index.get(id)).filter(Boolean);

  /** Every owner edit goes through here: save locally, then push to Drive shortly after. */
  function playlistsChanged() {
    playlists.updatedAt = Date.now();
    playlists.dirty = true;
    playlists.rev++;
    savePlaylistsLocal();
    renderLibrary();
    renderSyncUI();
    if (!drive.connected) return;
    if (!hasValidToken()) {
      requestOwnerSync(); // sign-in expired: renew now, while we still have the tap
      return;
    }
    clearTimeout(playlistPushTimer);
    playlistPushTimer = setTimeout(scheduleSync, 800);
  }

  function pruneFromPlaylists(trackIds) {
    const gone = new Set(trackIds);
    let changed = false;
    for (const p of playlists.items) {
      const before = p.trackIds.length;
      p.trackIds = p.trackIds.filter((id) => !gone.has(id));
      if (p.trackIds.length !== before) changed = true;
    }
    if (changed) playlistsChanged();
  }

  /* ---- Routes: #/ (songs) · #/playlists · #/playlist/<id> ---- */
  function parseRoute() {
    const hash = location.hash;
    if (!hash || hash === '#' || hash === '#/') return { view: 'songs' };
    if (!hash.startsWith('#/')) return state.route; // in-page anchors (skip link) keep the current view
    const path = hash.slice(2);
    if (path === 'playlists') return { view: 'playlists' };
    const match = /^playlist\/(.+)$/.exec(path);
    return match ? { view: 'playlist', id: decodeURIComponent(match[1]) } : { view: 'songs' };
  }

  function resolveRoute() {
    const route = state.route;
    if (route.view !== 'playlist') return route;
    const playlist = visiblePlaylists().find((p) => p.id === route.id);
    if (playlist) return { view: 'playlist', id: route.id, playlist };
    // Deleted, made private, or not loaded yet: fall back to the playlist list.
    if (state.loaded) {
      state.route = { view: 'playlists' };
      history.replaceState(null, '', '#/playlists');
    }
    return { view: 'playlists' };
  }

  window.addEventListener('hashchange', () => {
    const next = parseRoute();
    if (next === state.route) return;
    state.route = next;
    closeMenu(false);
    renderLibrary();
    window.scrollTo(0, 0);
  });

  /* ---- Header + grid rendering ---- */
  function renderViewChrome(route) {
    const tab = route.view === 'songs' ? 'songs' : 'playlists';
    $$('[data-view-tab]').forEach((link) => {
      if (link.dataset.viewTab === tab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    el.backLink.hidden = route.view !== 'playlist';
    el.playlistActions.hidden = route.view !== 'playlist';

    if (route.view === 'songs') {
      el.title.textContent = 'Your Library';
      return;
    }
    if (route.view === 'playlists') {
      el.title.textContent = 'Playlists';
      el.stats.textContent = state.loaded ? plural(visiblePlaylists().length, 'playlist') : ' ';
      return;
    }
    const p = route.playlist;
    const tracks = playlistTracks(p);
    const seconds = tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
    el.title.textContent = p.name;
    const parts = [];
    if (isOwnerUi()) parts.push(p.visibility === 'public' ? 'Public' : 'Private');
    parts.push(plural(tracks.length, 'song'));
    if (seconds) parts.push(formatTotalDuration(seconds));
    el.stats.textContent = parts.join(' · ');
    el.playlistActions.innerHTML = `
      <button class="btn btn--primary" type="button" data-pl="play" ${tracks.length ? '' : 'disabled'}>${icon('play')}<span>Play</span></button>
      <button class="btn" type="button" data-pl="shuffle" ${tracks.length ? '' : 'disabled'}>${icon('shuffle')}<span>Shuffle</span></button>
      ${isOwnerUi() ? `
        <button class="btn" type="button" data-pl="edit">${icon('pencil')}<span>Edit</span></button>
        <button class="btn btn--quiet" type="button" data-pl="delete">${icon('trash')}<span>Delete</span></button>` : ''}`;
    el.playlistEmpty.innerHTML = `
      <div class="state__icon" aria-hidden="true">${icon('list')}</div>
      <h2 class="state__title">This playlist is empty</h2>
      <p class="state__text">${isOwnerUi() ? 'Add songs from your library: tap ⋮ on any song, then “Add to Playlist”.' : 'Songs added to this playlist will show up here.'}</p>`;
  }

  function playlistArtMarkup(playlist, tracks) {
    if (tracks.length >= 4) {
      return `<span class="pl-art pl-art--grid">${tracks.slice(0, 4).map((t) => `<span class="cover">${coverMarkup(t)}</span>`).join('')}</span>`;
    }
    if (tracks.length) return `<span class="pl-art"><span class="cover">${coverMarkup(tracks[0])}</span></span>`;
    return `<span class="pl-art pl-art--empty" style="--h:${hueFor(playlist.name)}">${icon('list')}</span>`;
  }

  function renderPlaylistGrid() {
    const terms = state.query.toLowerCase().split(/\s+/).filter(Boolean);
    const list = visiblePlaylists()
      .filter((p) => terms.every((term) => p.name.toLowerCase().includes(term)))
      .sort(newestFirst);
    const index = trackIndex();
    const owner = isOwnerUi();
    el.results.textContent = '';

    const cards = list.map((p) => {
      const tracks = playlistTracks(p, index);
      const visibility = owner
        ? `${icon(p.visibility === 'public' ? 'globe' : 'lock')}<span>${p.visibility === 'public' ? 'Public' : 'Private'}</span><span aria-hidden="true">·</span>`
        : '';
      return `
        <a class="pl-card" href="#/playlist/${encodeURIComponent(p.id)}">
          ${playlistArtMarkup(p, tracks)}
          <span class="pl-card__name">${escapeHtml(p.name)}</span>
          <span class="pl-card__meta">${visibility}<span>${plural(tracks.length, 'song')}</span></span>
        </a>`;
    }).join('');

    const newCard = owner && !terms.length
      ? `<button class="pl-card pl-card--new" type="button" data-action="new-playlist">
           <span class="pl-art">${icon('plus')}</span>
           <span class="pl-card__name">New Playlist</span>
           <span class="pl-card__meta">Private or public</span>
         </button>`
      : '';

    let notice = '';
    if (!list.length && terms.length) {
      notice = `<div class="state pl-grid__wide"><h2 class="state__title">No playlists found</h2><p class="state__text">Try another name.</p></div>`;
    } else if (!list.length && !owner) {
      notice = `<div class="state pl-grid__wide"><div class="state__icon" aria-hidden="true">${icon('list')}</div><h2 class="state__title">No playlists yet</h2><p class="state__text">Playlists shared with you will show up here.</p></div>`;
    } else if (!list.length) {
      notice = `<p class="pl-grid__hint pl-grid__wide">Create a playlist, then add songs from your library with ⋮ → Add to Playlist. Private playlists are only visible to you; public ones are visible to everyone with the link.</p>`;
    }
    el.playlistGrid.innerHTML = newCard + cards + notice;
  }

  /* ---- Owner actions ---- */
  function openPlaylistDialog(id = null, trackIds = []) {
    if (!isOwnerUi()) return;
    const playlist = id ? playlists.items.find((p) => p.id === id) : null;
    editingPlaylistId = playlist ? playlist.id : null;
    newPlaylistTrackIds = trackIds;
    el.playlistDialogTitle.textContent = playlist ? 'Edit Playlist' : 'New Playlist';
    el.playlistSave.textContent = playlist ? 'Save' : 'Create';
    el.playlistName.value = playlist ? playlist.name : '';
    el.playlistForm.elements.visibility.value = playlist ? playlist.visibility : 'private';
    if (el.addToPlaylistDialog.open) el.addToPlaylistDialog.close();
    el.playlistDialog.showModal();
    el.playlistName.focus();
    el.playlistName.select();
  }

  el.playlistForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = el.playlistName.value.trim();
    if (!name) return;
    const visibility = el.playlistForm.elements.visibility.value === 'public' ? 'public' : 'private';
    el.playlistDialog.close();
    if (visibility === 'public' && !publicLibrary()) toast('Public playlists appear to listeners once your library is shared', 'info');

    if (editingPlaylistId) {
      const playlist = playlists.items.find((p) => p.id === editingPlaylistId);
      if (!playlist) return;
      playlist.name = name;
      playlist.visibility = visibility;
      playlistsChanged();
      toast('Playlist updated');
      return;
    }
    const playlist = sanitizePlaylist({ name, visibility, trackIds: newPlaylistTrackIds, createdAt: Date.now() });
    playlists.items.unshift(playlist);
    playlistsChanged();
    if (newPlaylistTrackIds.length) {
      toast(`Added to “${name}”`);
    } else {
      toast(`Created “${name}”`);
      location.hash = `#/playlist/${encodeURIComponent(playlist.id)}`;
    }
    newPlaylistTrackIds = [];
  });

  async function deletePlaylist(id) {
    const playlist = playlists.items.find((p) => p.id === id);
    if (!playlist || !isOwnerUi()) return;
    const confirmed = await confirmAction({
      title: 'Delete playlist?',
      message: `“${playlist.name}” will be deleted. The songs stay in your library.`,
      confirmLabel: 'Delete',
    });
    if (!confirmed) return;
    playlists.items = playlists.items.filter((p) => p.id !== id);
    if (state.route.view === 'playlist' && state.route.id === id) location.hash = '#/playlists';
    playlistsChanged();
    toast('Playlist deleted');
  }

  function removeFromPlaylist(playlistId, trackId) {
    const playlist = playlists.items.find((p) => p.id === playlistId);
    if (!playlist) return;
    if (canCollab()) {
      collabEdit(playlist, 'remove', [trackId], `Removed from “${playlist.name}”`);
      return;
    }
    playlist.trackIds = playlist.trackIds.filter((id) => id !== trackId);
    playlistsChanged();
    toast(`Removed from “${playlist.name}”`);
  }

  function playPlaylist(playlist, { shuffle = false } = {}) {
    const ids = playlistTracks(playlist).map((t) => t.id).filter(canPlayNow);
    if (!ids.length) {
      toast("You're offline — none of these songs are downloaded yet.", 'error');
      return;
    }
    if (shuffle && !state.shuffle) {
      state.shuffle = true;
      savePrefs();
    }
    const start = shuffle ? ids[Math.floor(Math.random() * ids.length)] : ids[0];
    playTrack(start, { context: playlistTracks(playlist).map((t) => t.id) });
  }

  el.playlistActions.addEventListener('click', (event) => {
    const button = event.target.closest('[data-pl]');
    const route = resolveRoute();
    if (!button || button.disabled || route.view !== 'playlist') return;
    const action = button.dataset.pl;
    if (action === 'play') playPlaylist(route.playlist);
    else if (action === 'shuffle') playPlaylist(route.playlist, { shuffle: true });
    else if (action === 'edit') openPlaylistDialog(route.playlist.id);
    else if (action === 'delete') deletePlaylist(route.playlist.id);
  });

  /* ---- "Add to Playlist" dialog (toggle a song in several playlists at once) ---- */
  function openAddToPlaylist(trackIds) {
    if (!isOwnerUi() && !canCollab()) return;
    addToPlaylistIds = trackIds;
    const first = getTrack(trackIds[0]);
    el.atpSong.textContent = first ? first.title : '';
    renderAddToPlaylist();
    el.addToPlaylistDialog.showModal();
  }

  function renderAddToPlaylist() {
    const index = trackIndex();
    const rows = [...visiblePlaylists()].sort(newestFirst).map((p) => {
      const added = addToPlaylistIds.every((id) => p.trackIds.includes(id));
      return `
        <li><button class="atp-item" type="button" data-atp="${escapeHtml(p.id)}" aria-pressed="${added}">
          <span class="atp-item__icon">${icon(p.visibility === 'public' ? 'globe' : 'lock')}</span>
          <span class="atp-item__text">
            <span class="atp-item__name">${escapeHtml(p.name)}</span>
            <span class="atp-item__meta">${p.visibility === 'public' ? 'Public' : 'Private'} · ${plural(playlistTracks(p, index).length, 'song')}</span>
          </span>
          <span class="atp-item__check" aria-hidden="true">${icon('check')}</span>
        </button></li>`;
    }).join('');
    const newRow = isOwnerUi() ? `
      <li><button class="atp-item atp-item--new" type="button" data-atp-new>
        <span class="atp-item__icon">${icon('plus')}</span>
        <span class="atp-item__text"><span class="atp-item__name">New Playlist</span></span>
      </button></li>` : '';
    el.atpList.innerHTML = newRow + (rows || '<li class="lyrics-results__state">No public playlists yet.</li>');
  }

  el.atpList.addEventListener('click', (event) => {
    if (event.target.closest('[data-atp-new]')) {
      openPlaylistDialog(null, addToPlaylistIds);
      return;
    }
    const button = event.target.closest('[data-atp]');
    const playlist = button && playlists.items.find((p) => p.id === button.dataset.atp);
    if (!playlist) return;
    const added = addToPlaylistIds.every((id) => playlist.trackIds.includes(id));
    if (canCollab()) {
      collabEdit(playlist, added ? 'remove' : 'add', [...addToPlaylistIds], added ? `Removed from “${playlist.name}”` : `Added to “${playlist.name}”`);
      return;
    }
    if (added) playlist.trackIds = playlist.trackIds.filter((id) => !addToPlaylistIds.includes(id));
    else addToPlaylistIds.forEach((id) => { if (!playlist.trackIds.includes(id)) playlist.trackIds.push(id); });
    playlistsChanged();
    renderAddToPlaylist();
    toast(added ? `Removed from “${playlist.name}”` : `Added to “${playlist.name}”`);
  });

  /* ---- Friends' edits via the playlist server ---- */
  const readEditCode = () => { try { return localStorage.getItem(EDIT_CODE_KEY) || ''; } catch { return ''; } };
  const saveEditCode = (code) => { try { localStorage.setItem(EDIT_CODE_KEY, code); } catch { /* ask again next time */ } };
  const forgetEditCode = () => { try { localStorage.removeItem(EDIT_CODE_KEY); } catch { /* nothing saved */ } };

  async function playlistServer(path, body) {
    try {
      return await fetch(`${PLAYLIST_SERVER}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch {
      return null; // offline or server unreachable
    }
  }

  /** The saved edit code, or ask once (checked with the server before saving). Resolves '' if cancelled. */
  function getEditCode() {
    const saved = readEditCode();
    if (saved) return Promise.resolve(saved);
    return new Promise((resolve) => {
      el.collabCode.value = '';
      el.collabError.hidden = true;
      const onSubmit = async (event) => {
        event.preventDefault();
        const code = el.collabCode.value.trim();
        if (!code) return;
        el.collabSubmit.disabled = true;
        const response = await playlistServer('/verify', { code });
        el.collabSubmit.disabled = false;
        if (response && response.ok) {
          saveEditCode(code);
          cleanup();
          el.collabDialog.close();
          resolve(code);
          return;
        }
        el.collabError.hidden = false;
        el.collabError.textContent = !response ? "Can't reach the playlist server. Check your internet connection."
          : response.status === 429 ? 'Too many tries. Wait a few minutes and try again.'
            : "That code didn't work. Check it with the owner.";
      };
      const onClose = () => { cleanup(); resolve(''); };
      const cleanup = () => {
        el.collabForm.removeEventListener('submit', onSubmit);
        el.collabDialog.removeEventListener('close', onClose);
      };
      el.collabForm.addEventListener('submit', onSubmit);
      el.collabDialog.addEventListener('close', onClose, { once: true });
      el.collabDialog.showModal();
      el.collabCode.focus();
    });
  }

  /**
   * A friend's add/remove on a public playlist. The change shows instantly; the server (a few Google
   * round-trips, often seconds) confirms in the background. Requests go one at a time, in order, and a
   * refused change is rolled back with an explanation.
   */
  let collabChain = Promise.resolve();
  let collabPending = 0;

  function applyTrackChange(playlist, op, trackIds) {
    if (op === 'add') trackIds.forEach((id) => { if (!playlist.trackIds.includes(id)) playlist.trackIds.push(id); });
    else playlist.trackIds = playlist.trackIds.filter((id) => !trackIds.includes(id));
  }

  function refreshPlaylistViews() {
    savePlaylistsLocal();
    renderLibrary();
    if (el.addToPlaylistDialog.open) renderAddToPlaylist();
  }

  async function sendCollabEdit(code, playlistId, op, trackIds) {
    const response = await playlistServer('/edit', { code, playlistId, op, trackIds, fileId: playlists.publicFileId || undefined });
    if (!response) return { error: "You're offline — playlist changes need internet." };
    if (response.status === 401) {
      forgetEditCode();
      return { error: 'That edit code no longer works. Ask the owner for the new one.' };
    }
    if (response.status === 429) return { error: 'Too many tries. Wait a few minutes and try again.' };
    if (!response.ok) return { error: "Couldn't update the playlist. Try again." };
    return { doc: (await response.json()).doc };
  }

  async function collabEdit(playlist, op, trackIds, message) {
    const code = await getEditCode();
    if (!code) return;
    const before = [...playlist.trackIds];
    applyTrackChange(playlist, op, trackIds);
    refreshPlaylistViews();
    toast(message);
    collabPending++;
    collabChain = collabChain.then(async () => {
      const result = await sendCollabEdit(code, playlist.id, op, trackIds).catch(() => ({ error: "Couldn't update the playlist. Try again." }));
      collabPending--;
      if (result.doc) {
        // Take the server's version once nothing else is still on its way (it includes others' edits).
        if (!collabPending) {
          playlists.items = (result.doc.playlists || []).map((p) => ({ ...sanitizePlaylist(p), visibility: 'public' }));
          playlists.updatedAt = result.doc.updatedAt || Date.now();
          playlists.dirty = false;
          refreshPlaylistViews();
        }
        return;
      }
      // Undo just this change.
      const current = playlists.items.find((p) => p.id === playlist.id);
      if (current) {
        if (op === 'add') current.trackIds = current.trackIds.filter((id) => !trackIds.includes(id) || before.includes(id));
        else trackIds.forEach((id) => { if (before.includes(id) && !current.trackIds.includes(id)) current.trackIds.push(id); });
        refreshPlaylistViews();
      }
      toast(result.error, 'error', 5000);
    });
  }

  /* ---- Google Drive storage ---- */
  async function findDriveFileId(fetcher, q) {
    const params = new URLSearchParams({ q, fields: 'files(id)', orderBy: 'createdTime', pageSize: '5', spaces: 'drive' });
    const body = await (await fetcher(`${DRIVE_API}/files?${params}`)).json();
    return (body.files && body.files[0] && body.files[0].id) || null;
  }

  const playlistFolderQuery = (parentId) =>
    `'${parentId}' in parents and mimeType='${DRIVE_FOLDER_MIME}' and name='${PLAYLIST_FOLDER_NAME}' and trashed=false`;
  const publicPlaylistsQuery = (folderId) => `'${folderId}' in parents and name='${PUBLIC_PLAYLISTS_FILE}' and trashed=false`;
  const privatePlaylistsQuery = `'root' in parents and name='${PRIVATE_PLAYLISTS_FILE}' and trashed=false`;
  const readDriveJson = async (fetcher, id) => (await fetcher(`${DRIVE_API}/files/${id}?alt=media`)).json();

  async function writeDriveJson(fileId, metadata, data) {
    const json = JSON.stringify(data);
    if (fileId) {
      await driveFetch(`${DRIVE_UPLOAD_API}/files/${fileId}?uploadType=media&fields=id`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: json,
      });
      return fileId;
    }
    const { body, contentType } = multipartBody({ ...metadata, mimeType: 'application/json' }, new Blob([json], { type: 'application/json' }));
    const response = await driveFetch(`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body,
    });
    return (await response.json()).id;
  }

  /** Owner: push local edits, or pull the latest from Drive when nothing is waiting. */
  async function syncPlaylists(libraryFolderId) {
    let folderId = await findDriveFileId(driveFetch, playlistFolderQuery(libraryFolderId));
    if (!folderId) {
      const created = await driveFetch(`${DRIVE_API}/files?fields=id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: PLAYLIST_FOLDER_NAME, mimeType: DRIVE_FOLDER_MIME, parents: [libraryFolderId] }),
      });
      folderId = (await created.json()).id;
    }
    const publicId = await findDriveFileId(driveFetch, publicPlaylistsQuery(folderId));
    const privateId = await findDriveFileId(driveFetch, privatePlaylistsQuery);
    const rev = playlists.rev;

    if (playlists.dirty) {
      if (publicId) mergeFriendEdits(await readDriveJson(driveFetch, publicId));
      const doc = (visibility) => ({
        version: 1,
        updatedAt: playlists.updatedAt,
        playlists: playlists.items.filter((p) => p.visibility === visibility),
      });
      await writeDriveJson(publicId, { name: PUBLIC_PLAYLISTS_FILE, parents: [folderId] }, doc('public'));
      await writeDriveJson(privateId, { name: PRIVATE_PLAYLISTS_FILE }, doc('private')); // My Drive root, not shared
      if (playlists.rev === rev) playlists.dirty = false;
      playlists.base = snapshotPublic();
      savePlaylistsLocal();
      renderLibrary();
      return;
    }

    const [pub, priv] = await Promise.all([
      publicId ? readDriveJson(driveFetch, publicId) : null,
      privateId ? readDriveJson(driveFetch, privateId) : null,
    ]);
    if ((!pub && !priv) || playlists.rev !== rev) return; // nothing saved yet, or edited meanwhile
    playlists.items = [
      ...((pub && pub.playlists) || []).map((p) => ({ ...sanitizePlaylist(p), visibility: 'public' })),
      ...((priv && priv.playlists) || []).map((p) => ({ ...sanitizePlaylist(p), visibility: 'private' })),
    ];
    playlists.updatedAt = Math.max((pub && pub.updatedAt) || 0, (priv && priv.updatedAt) || 0);
    playlists.base = snapshotPublic();
    savePlaylistsLocal();
  }

  /** Listener: read the public playlists with the shared-library key. */
  async function pullPublicPlaylists() {
    const folderId = await findDriveFileId(publicFetch, playlistFolderQuery(PUBLIC_FOLDER_ID));
    const fileId = folderId && (await findDriveFileId(publicFetch, publicPlaylistsQuery(folderId)));
    const doc = fileId ? await readDriveJson(publicFetch, fileId) : null;
    playlists.publicFileId = fileId || '';
    playlists.items = ((doc && doc.playlists) || []).map((p) => ({ ...sanitizePlaylist(p), visibility: 'public' }));
    playlists.updatedAt = (doc && doc.updatedAt) || 0;
    playlists.dirty = false;
    savePlaylistsLocal();
  }

  /* =========================================================
     Lyrics
     Found automatically on each device from LRCLIB (free, no key) and cached
     there. Synced lyrics highlight the current line as the song plays.
     The owner's "Wrong lyrics?" choice is saved with the song in Drive
     (property `ly`), so every device uses it; a listener's choice stays local.
     ========================================================= */
  const LRCLIB_API = 'https://lrclib.net/api';
  const LYRICS_OPEN_KEY = 'baterbonia:lyrics-open';
  const LYRICS_RETRY_MS = 14 * 24 * 60 * 60 * 1000; // re-check "not found" songs every two weeks
  // "가사" (Korean for lyrics) sits outside \b: word boundaries don't apply to Hangul.
  const LYRICS_NOISE = /\b(official|video|audio|lyrics?|visuali[sz]er|m\/?v|hd|hq|4k|remaster(ed)?|explicit|clean|colou?r coded|music video)\b|가사/i;

  /** Separate small database so adding it never forces an upgrade of the music database. */
  const lyricsCache = {
    ready: null,
    db: null,
    memory: new Map(),
    ids: new Set(), // songs with saved lyrics (or a saved "no lyrics"), for the offline panel
    has(id) { return this.ids.has(id); },
    open() {
      this.ready = this.ready || new Promise((resolve) => {
        try {
          const request = indexedDB.open('baterbonia-lyrics', 1);
          request.onupgradeneeded = () => request.result.createObjectStore('lyrics', { keyPath: 'id' });
          request.onsuccess = () => {
            this.db = request.result;
            const keys = this.db.transaction('lyrics').objectStore('lyrics').getAllKeys();
            keys.onsuccess = () => { keys.result.forEach((key) => this.ids.add(key)); resolve(); };
            keys.onerror = () => resolve();
          };
          request.onerror = () => resolve(); // fall back to memory
        } catch {
          resolve();
        }
      });
      return this.ready;
    },
    async get(id) {
      await this.open();
      if (!this.db) return this.memory.get(id) || null;
      return (await requestToPromise(this.db.transaction('lyrics').objectStore('lyrics').get(id))) || null;
    },
    async put(record) {
      await this.open();
      this.ids.add(record.id);
      if (!this.db) {
        this.memory.set(record.id, record);
        return;
      }
      const tx = this.db.transaction('lyrics', 'readwrite');
      tx.objectStore('lyrics').put(record);
      await transactionDone(tx);
    },
  };

  /* ---- LRCLIB ---- */
  async function lrclibRequest(path) {
    let response;
    try {
      response = await fetch(`${LRCLIB_API}${path}`);
    } catch {
      throw new UserFacingError('offline');
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`LRCLIB ${response.status}`);
    return response.json();
  }
  const lrclibSearch = async (q) => (await lrclibRequest(`/search?q=${encodeURIComponent(q)}`)) || [];
  const lrclibGet = (id) => lrclibRequest(`/get/${encodeURIComponent(id)}`);

  /** Turn "5 Seconds of Summer - Amnesia (Official Video)" into { artist, title } worth searching for. */
  function lyricsQuery(track) {
    let title = track.title || titleFromFileName(track.fileName || '');
    let artist = track.artist && track.artist !== UNKNOWN_ARTIST ? track.artist : '';
    title = title.replace(/[([{【]([^)\]}】]*)[)\]}】]/g, (whole, inner) =>
      (LYRICS_NOISE.test(inner) || /^\s*(feat|ft)\.?\s/i.test(inner) ? ' ' : whole));
    if (!artist) {
      const dash = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
      if (dash) [, artist, title] = dash;
    } else if (title.toLowerCase().startsWith(`${artist.toLowerCase()} - `)) {
      title = title.slice(artist.length + 3);
    }
    title = title
      .replace(/\s+(official\s+(music\s+)?(video|audio)|lyrics?|lyric video)\s*$/i, '')
      .replace(/\s+(feat|ft)\.?\s.+$/i, '');
    const tidy = (s) => s.replace(/["“”]/g, '').replace(/\s+/g, ' ').trim();
    return { artist: tidy(artist), title: tidy(title) };
  }

  const normalizeName = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '');

  /** Best match: same song name, closest length, synced preferred, artist agreeing. */
  function pickLyrics(results, track, query) {
    const want = normalizeName(query.title);
    const wantArtist = normalizeName(query.artist);
    let best = null;
    let bestScore = Infinity;
    for (const r of results || []) {
      if (!r.syncedLyrics && !r.plainLyrics) continue;
      const name = normalizeName(r.trackName);
      if (!want || !name || !(name.includes(want) || want.includes(name))) continue;
      // Unknown length is a weak match, not a perfect one.
      const diff = track.duration && r.duration ? Math.abs(track.duration - r.duration) : 12;
      if (diff > 45) continue; // a different cut of the song: timings would be wrong
      const artistName = normalizeName(r.artistName);
      // Same title by a different artist is a different song: wrong lyrics are worse than none.
      if (wantArtist && artistName && !(artistName.includes(wantArtist) || wantArtist.includes(artistName))) continue;
      let score = diff;
      if (!r.syncedLyrics) score += 20;
      if (name !== want) score += 5;
      if (score < bestScore) {
        best = r;
        bestScore = score;
      }
    }
    return best;
  }

  const lyricsFromResult = (r) => ({
    source: 'lrclib',
    lrclibId: String(r.id),
    synced: r.syncedLyrics || null,
    plain: r.plainLyrics || null,
    matched: `${r.trackName} — ${r.artistName}`,
  });

  async function findLyricsAutomatically(track) {
    const query = lyricsQuery(track);
    const searches = [...new Set([[query.artist, query.title].filter(Boolean).join(' '), query.title])].filter(Boolean);
    for (const q of searches) {
      const best = pickLyrics(await lrclibSearch(q), track, query);
      if (best) return lyricsFromResult(best);
    }
    return { source: 'none' };
  }

  /** Cached lyrics if still valid, otherwise fetch (owner's choice > automatic search). */
  async function getLyrics(track) {
    const cached = await lyricsCache.get(track.id);
    const ownerChoice = track.lyricsId || '';
    if (cached) {
      const stillRight = cached.pinned
        || (!ownerChoice && !(cached.source === 'none' && Date.now() - cached.fetchedAt > LYRICS_RETRY_MS))
        || (ownerChoice === 'none' && cached.source === 'none')
        || (ownerChoice && cached.lrclibId === ownerChoice);
      if (stillRight) return cached;
    }
    if (!navigator.onLine) return cached || { offline: true };
    let found;
    try {
      if (ownerChoice === 'none') found = { source: 'none' };
      else if (ownerChoice) {
        const result = await lrclibGet(ownerChoice);
        found = result ? lyricsFromResult(result) : await findLyricsAutomatically(track);
      } else found = await findLyricsAutomatically(track);
    } catch (error) {
      if (error.message === 'offline') return cached || { offline: true };
      throw error;
    }
    const record = { id: track.id, fetchedAt: Date.now(), ...found };
    await lyricsCache.put(record);
    return record;
  }

  /** "[01:02.50] text" lines → [{ time, text }], honouring [offset:±ms]. */
  function parseLrc(text) {
    const lines = [];
    let offset = 0;
    for (const raw of text.split(/\r?\n/)) {
      const off = raw.match(/^\[offset:\s*([+-]?\d+)\]/i);
      if (off) {
        offset = Number(off[1]) / 1000;
        continue;
      }
      const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      if (!stamps.length) continue;
      const words = raw.replace(/\[[^\]]*\]/g, '').trim();
      for (const s of stamps) lines.push({ time: Math.max(0, Number(s[1]) * 60 + Number(s[2]) - offset), text: words });
    }
    return lines.sort((a, b) => a.time - b.time);
  }

  /* ---- Panel ---- */
  const lyricsUi = { open: false, trackId: null, lines: [], synced: false, active: -1, manualScrollAt: 0, token: 0, looping: false };
  try { lyricsUi.open = localStorage.getItem(LYRICS_OPEN_KEY) === '1'; } catch { /* default closed */ }

  function setLyricsOpen(open) {
    lyricsUi.open = open;
    el.nowPlaying.classList.toggle('show-lyrics', open);
    $$('[data-action="lyrics"]').forEach((button) => {
      button.setAttribute('aria-pressed', String(open));
      button.setAttribute('aria-label', open ? 'Hide lyrics' : 'Show lyrics');
    });
    try { localStorage.setItem(LYRICS_OPEN_KEY, open ? '1' : '0'); } catch { /* optional */ }
    if (open) {
      lyricsUi.trackId = null;
      refreshLyricsPanel();
    }
  }

  /** Called whenever the player changes: load lyrics for a new song, keep the line sync running. */
  function refreshLyricsPanel() {
    if (!lyricsUi.open || !el.nowPlaying.open || !state.currentId) return;
    if (lyricsUi.trackId !== state.currentId) loadLyricsFor(state.currentId);
    startLyricsLoop();
  }

  function showLyricsMessage(text, action = '') {
    lyricsUi.lines = [];
    lyricsUi.synced = false;
    el.lyricsScroll.classList.remove('lyrics--plain');
    el.lyricsScroll.innerHTML = `
      <div class="lyrics__state">
        ${text === 'loading' ? '<span class="spinner" aria-hidden="true"></span><p>Finding lyrics…</p>' : `<p>${escapeHtml(text)}</p>`}
        ${action}
      </div>`;
  }

  async function loadLyricsFor(id, { record } = {}) {
    const token = ++lyricsUi.token;
    lyricsUi.trackId = id;
    lyricsUi.active = -1;
    const track = getTrack(id);
    if (!track) return;
    el.lyricsCredit.textContent = '';
    el.lyricsFix.hidden = true;
    showLyricsMessage('loading');
    let result;
    try {
      result = record || (await getLyrics(track));
    } catch (error) {
      console.warn('Lyrics failed', error);
      result = { error: true };
    }
    if (token === lyricsUi.token) renderLyrics(result);
  }

  function renderLyrics(result) {
    el.lyricsScroll.scrollTop = 0;
    el.lyricsFix.hidden = false;
    el.lyricsCredit.textContent = result.source === 'lrclib' ? 'Lyrics from LRCLIB' : '';
    if (result.offline) {
      el.lyricsFix.hidden = true;
      showLyricsMessage('Lyrics need an internet connection the first time.');
      return;
    }
    if (result.error) {
      showLyricsMessage("Couldn't load lyrics right now.", '<button class="btn" type="button" data-lyrics="retry">Try again</button>');
      return;
    }
    if (result.source !== 'lrclib' || (!result.synced && !result.plain)) {
      el.lyricsFix.hidden = true;
      showLyricsMessage('No lyrics found for this song.', '<button class="btn" type="button" data-lyrics="search">Search lyrics</button>');
      return;
    }
    const lines = result.synced ? parseLrc(result.synced) : [];
    if (lines.length) {
      lyricsUi.lines = lines;
      lyricsUi.synced = true;
      el.lyricsScroll.classList.remove('lyrics--plain');
      el.lyricsScroll.innerHTML = lines
        .map((line, i) => `<p class="lyric-line" data-index="${i}">${line.text ? escapeHtml(line.text) : '♪'}</p>`)
        .join('');
    } else {
      lyricsUi.lines = [];
      lyricsUi.synced = false;
      el.lyricsScroll.classList.add('lyrics--plain');
      el.lyricsScroll.innerHTML = result.plain
        .split(/\r?\n/)
        .map((line) => `<p class="lyric-line">${line.trim() ? escapeHtml(line) : '&nbsp;'}</p>`)
        .join('');
    }
  }

  function updateActiveLine(currentTime) {
    const lines = lyricsUi.lines;
    const target = currentTime + 0.15; // light up a moment early, like a real lyrics view
    let i = lyricsUi.active;
    if (i < 0 || lines[i].time > target) i = -1;
    while (i + 1 < lines.length && lines[i + 1].time <= target) i++;
    if (i === lyricsUi.active) return;
    const nodes = el.lyricsScroll.children;
    if (lyricsUi.active >= 0 && nodes[lyricsUi.active]) nodes[lyricsUi.active].classList.remove('is-active');
    lyricsUi.active = i;
    if (i < 0 || !nodes[i]) return;
    nodes[i].classList.add('is-active');
    // Follow the song, unless the listener scrolled away in the last few seconds.
    if (performance.now() - lyricsUi.manualScrollAt > 3500) {
      el.lyricsScroll.scrollTo({ top: nodes[i].offsetTop - el.lyricsScroll.clientHeight * 0.38, behavior: 'smooth' });
    }
  }

  function startLyricsLoop() {
    if (lyricsUi.looping) return;
    lyricsUi.looping = true;
    const tick = () => {
      if (!lyricsUi.open || !el.nowPlaying.open) {
        lyricsUi.looping = false;
        return;
      }
      if (lyricsUi.synced && lyricsUi.lines.length && loadedId === lyricsUi.trackId) updateActiveLine(audio.currentTime);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  el.lyricsScroll.addEventListener('click', (event) => {
    const action = event.target.closest('[data-lyrics]');
    if (action) {
      if (action.dataset.lyrics === 'retry') loadLyricsFor(state.currentId);
      else openLyricsSearch();
      return;
    }
    const line = event.target.closest('.lyric-line[data-index]');
    if (!line || !lyricsUi.synced) return;
    lyricsUi.manualScrollAt = 0;
    seekTo(lyricsUi.lines[Number(line.dataset.index)].time);
    if (audio.paused) togglePlay();
  });
  ['wheel', 'touchmove', 'keydown'].forEach((type) =>
    el.lyricsScroll.addEventListener(type, () => { lyricsUi.manualScrollAt = performance.now(); }, { passive: true }));
  el.lyricsFix.addEventListener('click', () => openLyricsSearch());

  /* ---- "Wrong lyrics?" search ---- */
  let lyricsSearchTrackId = null;
  let lyricsSearchResults = [];

  function openLyricsSearch() {
    const track = getTrack(state.currentId);
    if (!track) return;
    lyricsSearchTrackId = track.id;
    const query = lyricsQuery(track);
    el.lyricsQuery.value = [query.artist, query.title].filter(Boolean).join(' ');
    el.lyricsScope.textContent = isListener()
      ? 'Your choice is saved on this device.'
      : track.driveId && drive.connected
        ? 'Your choice is saved with the song, so everyone sees these lyrics.'
        : 'Your choice is saved with this song.';
    el.lyricsResults.innerHTML = '';
    el.lyricsDialog.showModal();
    runLyricsSearch();
  }

  async function runLyricsSearch() {
    const q = el.lyricsQuery.value.trim();
    if (!q) return;
    el.lyricsResults.innerHTML = '<li class="lyrics-results__state"><span class="spinner" aria-hidden="true"></span></li>';
    try {
      lyricsSearchResults = (await lrclibSearch(q)).filter((r) => r.syncedLyrics || r.plainLyrics).slice(0, 25);
    } catch (error) {
      el.lyricsResults.innerHTML = `<li class="lyrics-results__state">${error.message === 'offline' ? "You're offline." : "Search isn't working right now."}</li>`;
      return;
    }
    const current = (await lyricsCache.get(lyricsSearchTrackId)) || {};
    const track = getTrack(lyricsSearchTrackId);
    el.lyricsResults.innerHTML = lyricsSearchResults.length
      ? lyricsSearchResults.map((r, i) => {
          const lengthNote = r.duration ? formatTime(r.duration) : '';
          const close = track && track.duration && r.duration && Math.abs(track.duration - r.duration) <= 5 ? ' · same length' : '';
          return `
            <li><button class="lyrics-result" type="button" data-result="${i}" ${current.lrclibId === String(r.id) ? 'aria-current="true"' : ''}>
              <span class="lyrics-result__name">${escapeHtml(r.trackName)}</span>
              <span class="lyrics-result__meta">${escapeHtml(r.artistName)}${lengthNote ? ` · ${lengthNote}` : ''}${close} · ${r.syncedLyrics ? 'Synced' : 'Plain text'}</span>
            </button></li>`;
        }).join('')
      : '<li class="lyrics-results__state">Nothing found. Try fewer words, or just the song title.</li>';
  }

  async function chooseLyrics(result) {
    const track = getTrack(lyricsSearchTrackId);
    if (!track) return;
    const record = { id: track.id, fetchedAt: Date.now(), ...(result ? lyricsFromResult(result) : { source: 'none' }) };
    if (isListener()) {
      record.pinned = true; // listeners can't change the shared library
    } else {
      track.lyricsId = result ? String(result.id) : 'none';
      if (track.driveId && drive.connected) track.lyricsDirty = true;
      await store.putTracks([track]);
      requestOwnerSync();
    }
    await lyricsCache.put(record);
    el.lyricsDialog.close();
    if (state.currentId === track.id) loadLyricsFor(track.id, { record });
    toast(result ? 'Lyrics updated' : 'Marked as having no lyrics');
  }

  el.lyricsSearchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    runLyricsSearch();
  });
  el.lyricsResults.addEventListener('click', (event) => {
    const button = event.target.closest('[data-result]');
    if (button) chooseLyrics(lyricsSearchResults[Number(button.dataset.result)]);
  });
  el.lyricsNone.addEventListener('click', () => chooseLyrics(null));

  // Start in whichever state the listener left it.
  setLyricsOpen(lyricsUi.open);
  // Load the list of saved lyrics early so the offline panel counts them correctly.
  lyricsCache.open().then(() => renderSyncUI());

  /* =========================================================
     Event wiring
     ========================================================= */
  // Track rows (delegated)
  el.rows.addEventListener('click', (event) => {
    const row = event.target.closest('.track');
    if (!row) return;
    const id = row.dataset.id;
    const menuButton = event.target.closest('[data-row="menu"]');
    if (menuButton) {
      if (menuTrackId === id && !el.menu.hidden) closeMenu();
      else openMenu(id, menuButton);
      return;
    }
    if (id === state.currentId) togglePlay();
    else playFromView(id);
  });

  el.rows.addEventListener('contextmenu', (event) => {
    const row = event.target.closest('.track');
    if (!row) return;
    event.preventDefault();
    openMenu(row.dataset.id, null, { x: event.clientX, y: event.clientY });
  });

  // Global button actions
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button || button.disabled) return;
    switch (button.dataset.action) {
      case 'toggle': togglePlay(); break;
      case 'prev': playPrevious(); break;
      case 'next': playNext(); break;
      case 'shuffle': toggleShuffle(); break;
      case 'repeat': cycleRepeat(); break;
      case 'mute': toggleMute(); break;
      case 'expand': openNowPlaying(); break;
      case 'collapse': el.nowPlaying.close(); break;
      case 'fullscreen': toggleFullscreen(); break;
      case 'lyrics':
        if (!el.nowPlaying.open) {
          openNowPlaying();
          setLyricsOpen(true);
        } else {
          setLyricsOpen(!lyricsUi.open);
        }
        break;
      case 'open-add': openAddDialog(); break;
      case 'new-playlist': openPlaylistDialog(); break;
    }
  });

  // Tapping the compact mobile player opens the full-screen player.
  el.player.addEventListener('click', (event) => {
    if (MOBILE_QUERY.matches && !event.target.closest('button, input')) openNowPlaying();
  });

  // Seek bars
  seekRanges.forEach((range) => {
    range.addEventListener('input', () => {
      isSeeking = true;
      setRangeFill(range);
      const preview = (range.value / 1000) * currentDuration();
      bound('current').forEach((node) => { node.textContent = formatTime(preview); });
    });
    range.addEventListener('change', async () => {
      await seekTo((range.value / 1000) * currentDuration());
      isSeeking = false;
      updateProgress();
    });
    range.addEventListener('pointerup', () => setTimeout(() => { isSeeking = false; }, 0));
    range.addEventListener('blur', () => { isSeeking = false; });
    range.addEventListener('keydown', (event) => {
      // Arrow keys move in 5-second steps instead of 1/1000 of the song.
      if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') { event.preventDefault(); seekBy(-SEEK_STEP); }
      else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') { event.preventDefault(); seekBy(SEEK_STEP); }
    });
  });

  // Volume sliders
  volumeRanges.forEach((range) => {
    range.addEventListener('input', () => setVolume(range.value / 100));
  });

  // Search
  function setQuery(value) {
    state.query = value.trim();
    el.search.classList.toggle('has-value', value.length > 0);
    renderLibrary();
  }

  el.searchInput.addEventListener('input', () => setQuery(el.searchInput.value));
  el.searchInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (el.searchInput.value) {
      el.searchInput.value = '';
      setQuery('');
    } else {
      closeMobileSearch();
      el.searchInput.blur();
    }
  });

  function openMobileSearch() {
    el.topbar.classList.add('is-searching');
    el.searchInput.focus();
  }

  function closeMobileSearch() {
    if (!el.topbar.classList.contains('is-searching')) return;
    el.topbar.classList.remove('is-searching');
    el.searchOpen.focus();
  }

  el.searchOpen.addEventListener('click', openMobileSearch);
  el.searchClear.addEventListener('click', () => {
    el.searchInput.value = '';
    setQuery('');
    if (MOBILE_QUERY.matches) closeMobileSearch();
    else el.searchInput.focus();
  });

  // Sort
  el.sort.addEventListener('change', () => {
    state.sort = el.sort.value;
    savePrefs();
    renderLibrary();
  });

  el.clearLibrary.addEventListener('click', clearLibrary);

  // Dialog plumbing: close buttons and backdrop clicks
  $$('dialog').forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog && dialog !== el.nowPlaying) dialog.close('cancel');
      if (event.target.closest('[data-close]')) dialog.close();
    });
  });

  el.addDialog.addEventListener('close', () => {
    if (!isImporting) showDropzone();
  });

  // File picking and drag & drop
  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('keydown', (event) => {
    if (event.target === el.dropzone && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      el.fileInput.click();
    }
  });
  el.importMore.addEventListener('click', () => {
    showDropzone();
    el.fileInput.click();
  });
  el.fileInput.addEventListener('change', () => {
    addFiles(el.fileInput.files);
    el.fileInput.value = '';
  });

  const hasFiles = (event) => !!event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files');
  let dragDepth = 0;

  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth++;
    document.body.classList.add('is-dragging');
  });
  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('is-dragging');
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('is-dragging');
    el.dropzone.classList.remove('is-over');
    addFiles(event.dataTransfer.files);
  });

  el.dropzone.addEventListener('dragenter', () => el.dropzone.classList.add('is-over'));
  el.dropzone.addEventListener('dragleave', (event) => {
    if (!el.dropzone.contains(event.relatedTarget)) el.dropzone.classList.remove('is-over');
  });

  // Broken embedded artwork falls back to the placeholder.
  document.addEventListener('error', (event) => {
    const img = event.target;
    if (img.tagName === 'IMG' && img.closest('.cover')) img.outerHTML = coverMarkup(null);
  }, true);

  // Keyboard shortcuts
  const isTypingTarget = (target) =>
    !!target.closest && !!target.closest('input:not([type="range"]), textarea, select, [contenteditable=""], [contenteditable="true"]');

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    if (isTypingTarget(target)) return;
    if (target.closest && target.closest('.lyrics__scroll') && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) return;
    if (!el.menu.hidden) return;
    if ($$('dialog[open]').some((d) => d !== el.nowPlaying)) return;

    switch (event.key) {
      case ' ':
      case 'Spacebar':
        if (target.closest('button, a, [role="menuitem"]')) return; // let the focused control handle it
        event.preventDefault();
        togglePlay();
        break;
      case 'ArrowLeft':
        if (target.matches('input[type="range"]')) return;
        event.preventDefault();
        seekBy(-SEEK_STEP);
        break;
      case 'ArrowRight':
        if (target.matches('input[type="range"]')) return;
        event.preventDefault();
        seekBy(SEEK_STEP);
        break;
      case 'ArrowUp':
        if (target.matches('input[type="range"]')) return;
        event.preventDefault();
        setVolume((state.muted ? 0 : state.volume) + VOLUME_STEP);
        break;
      case 'ArrowDown':
        if (target.matches('input[type="range"]')) return;
        event.preventDefault();
        setVolume((state.muted ? 0 : state.volume) - VOLUME_STEP);
        break;
      case '/':
        event.preventDefault();
        if (MOBILE_QUERY.matches) openMobileSearch();
        else el.searchInput.focus();
        break;
    }
  });

  // Hardware media keys / lock-screen controls
  if ('mediaSession' in navigator) {
    const handlers = {
      play: () => togglePlay(),
      pause: () => audio.pause(),
      previoustrack: () => playPrevious(),
      nexttrack: () => playNext(),
      seekbackward: () => seekBy(-SEEK_STEP * 2),
      seekforward: () => seekBy(SEEK_STEP * 2),
      seekto: (details) => seekTo(details.seekTime),
    };
    Object.entries(handlers).forEach(([action, handler]) => {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* unsupported action */ }
    });
  }

  window.addEventListener('pagehide', () => {
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    artworkUrls.forEach((url) => URL.revokeObjectURL(url));
  });

  /* =========================================================
     Startup
     ========================================================= */
  async function init() {
    const prefs = loadPrefs();
    loadDrivePrefs();
    loadPlaylists();
    state.route = parseRoute();
    initGoogle();
    el.sort.value = state.sort;
    audio.volume = state.volume;
    audio.muted = state.muted;
    updateVolumeUI();
    renderPlayer();
    renderLibrary();

    try {
      await indexedDbStore.open();
      store = indexedDbStore;
    } catch (error) {
      console.error('IndexedDB unavailable', error);
      store = memoryStore;
      toast("Your browser blocked storage, so music won't be saved after you close this tab", 'error', 7000);
    }

    try {
      state.tracks = await store.getAllTracks();
    } catch (error) {
      console.error('Loading library failed', error);
      toast("Couldn't load your saved music", 'error');
    }

    // First visit as a listener: load the shared songs before showing anything (no empty-library flash).
    const firstVisit = isListener() && !state.tracks.length;
    if (firstVisit) await refreshSharedLibrary();

    state.loaded = true;
    renderLibrary();

    // Restore the last song into the player (paused) so the user can pick up where they left off.
    if (prefs.lastTrackId && getTrack(prefs.lastTrackId)) {
      state.currentId = prefs.lastTrackId;
      state.contextCursor = prefs.lastTrackId;
      renderPlayer();
      updateRowStates();
    }

    updateOnlineState();
    // Keep a copy of the site on this device so it opens without internet.
    if ('serviceWorker' in navigator && isHostedPage()) {
      navigator.serviceWorker.register('sw.js').catch((error) => console.warn('Offline mode unavailable', error));
    }
    if (isListener()) {
      if (!firstVisit) refreshSharedLibrary(); // pick up songs the owner added since last time
    } else if (drive.connected && hasValidToken()) {
      syncNow(); // a sign-in from earlier in this tab is still valid
    }
  }

  init();
})();
