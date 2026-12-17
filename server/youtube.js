import express from 'express';
import axios from 'axios';
import { spawn } from 'child_process';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '../.env'), quiet: true });

export const youtubeRouter = express.Router();

const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;
const AUDIO_URL_TTL_MS = 55 * 60 * 1000; // YouTube signed URLs last ~6h; 55 min gives safe re-use window
const audioUrlCache = new Map();
const inflightAudioUrlResolves = new Map();

// The binary to shell out to. Overridable so a host can point at a specific
// build (e.g. one inside a virtualenv) without editing code.
const YTDLP_BIN = process.env.YTDLP_BIN || 'yt-dlp';
// Which YouTube client yt-dlp impersonates. Pinned rather than left to yt-dlp's
// default, because that default moves between releases and YouTube treats the
// clients very differently: 2026.08.19 defaulted to VISIONOS (every URL played),
// 2026.10.21 switched to TVHTML5 and most URLs it returned were rejected with 403.
// The nightly upgrade correctly refused that release and rolled back, which left
// yt-dlp frozen. When YouTube moves again, change this env var — no deploy needed.
const YTDLP_PLAYER_CLIENT = process.env.YTDLP_PLAYER_CLIENT || 'visionos';
// Used to strip video from live HLS broadcasts (see streamLiveAudio).
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
// A yt-dlp run that hasn't produced a URL by now is not going to. Without this,
// a stalled process holds its concurrency slot forever and eventually wedges all
// audio playback — see acquireYtdlpSlot.
const YTDLP_TIMEOUT_MS = Number(process.env.YTDLP_TIMEOUT_MS || 25000);
// How long a request will wait for a free slot before giving up. Failing one
// request is far better than queueing every future one behind a stuck run.
const YTDLP_SLOT_WAIT_MS = Number(process.env.YTDLP_SLOT_WAIT_MS || 20000);

// ── yt-dlp concurrency limiter ──────────────────────────────────────────────
// Prevents hammering YouTube / the server when many tracks are warmed at once.
const MAX_CONCURRENT_YTDLP = 4;
let activeYtdlpCount = 0;
const ytdlpWaitQueue = [];

function acquireYtdlpSlot() {
  if (activeYtdlpCount < MAX_CONCURRENT_YTDLP) {
    activeYtdlpCount++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = { settled: false, timer: null };
    waiter.grant = () => {
      if (waiter.settled) return false; // timed out already; slot goes to the next
      waiter.settled = true;
      clearTimeout(waiter.timer);
      resolve();
      return true;
    };
    waiter.timer = setTimeout(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      const index = ytdlpWaitQueue.indexOf(waiter);
      if (index !== -1) ytdlpWaitQueue.splice(index, 1);
      reject(new Error('Timed out waiting for an audio extraction slot'));
    }, YTDLP_SLOT_WAIT_MS);
    ytdlpWaitQueue.push(waiter);
  });
}

function releaseYtdlpSlot() {
  // Hand the slot to the next waiter that is still around; anything that timed
  // out while queued would otherwise swallow the slot and shrink capacity.
  while (ytdlpWaitQueue.length > 0) {
    const waiter = ytdlpWaitQueue.shift();
    if (waiter.grant()) return; // transferred — active count stays the same
  }
  activeYtdlpCount--;
}

function proxiedThumb(url) {
  if (!url) return '';
  return `/media/thumb?src=${encodeURIComponent(url)}`;
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function getCachedAudioUrl(videoId) {
  const cached = audioUrlCache.get(videoId);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    audioUrlCache.delete(videoId);
    return null;
  }
  return cached;
}

// Ids that could not be resolved, remembered briefly.
//
// Without this, a track that can never resolve (deleted, region-blocked, private)
// re-spawns yt-dlp every time the room changes, because warmYoutubeQueueAhead runs
// on connect and on every queue mutation with no memory of failure. Each attempt
// holds one of only MAX_CONCURRENT_YTDLP slots for up to YTDLP_TIMEOUT_MS, so a
// single bad track can exhaust the limiter and make *good* tracks fail with
// "Timed out waiting for an audio extraction slot". One dud shouldn't starve the
// rest of the queue.
const unplayableCache = new Map();
const UNPLAYABLE_TTL_MS = 10 * 60 * 1000;

function markUnplayable(videoId) {
  unplayableCache.set(videoId, Date.now() + UNPLAYABLE_TTL_MS);
  if (unplayableCache.size > 500) {
    for (const [id, expiresAt] of unplayableCache.entries()) {
      if (expiresAt <= Date.now()) unplayableCache.delete(id);
    }
  }
}

function isKnownUnplayable(videoId) {
  const expiresAt = unplayableCache.get(videoId);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    unplayableCache.delete(videoId);
    return false;
  }
  return true;
}

function pruneAudioUrlCache(maxEntries = 500) {
  if (audioUrlCache.size <= maxEntries) return;
  for (const [key, value] of audioUrlCache.entries()) {
    if (value.expiresAt <= Date.now()) {
      audioUrlCache.delete(key);
    }
  }
}

async function resolveAudioUrl(videoId) {
  const cached = getCachedAudioUrl(videoId);
  if (cached) {
    return { audioUrl: cached.audioUrl, isLive: !!cached.isLive, fromCache: true };
  }

  // Checked before taking a slot, so a known-bad id costs nothing.
  if (isKnownUnplayable(videoId)) {
    const err = new Error('Failed to get audio URL');
    err.details = `${videoId} failed recently; not retrying yet`;
    throw err;
  }

  const existingResolve = inflightAudioUrlResolves.get(videoId);
  if (existingResolve) {
    return existingResolve;
  }

  const resolvePromise = (async () => {
    await acquireYtdlpSlot();
    try {
      const url = `https://www.youtube.com/watch?v=${videoId}`;
      const ytdlp = spawn(YTDLP_BIN, [
        // Prefer the highest-bitrate audio-only stream. Opus (webm) and m4a both play
        // in browsers and the Discord Activity webview; -S sorts candidates so the
        // best audio bitrate (abr) wins instead of defaulting to a compatibility format.
        //
        // Live streams publish no audio-only format at all — only muxed HLS variants
        // (91-96) — which is why they used to fail outright with "Requested format is
        // not available". The video track is stripped when serving, so the variant is
        // chosen purely on its audio: 93 carries 44.1kHz AAC-LC (~130kbps), while 91
        // is 22kHz HE-AAC and 95+ costs far more bandwidth for identical audio.
        '-f', 'bestaudio[acodec=opus]/bestaudio[ext=m4a]/bestaudio/93/91/worst',
        '-S', 'acodec:opus,abr,asr',
        '--no-playlist',
        '--no-warnings',
        '--extractor-args', `youtube:player_client=${YTDLP_PLAYER_CLIENT}`,
        // Two lines out: liveness, then the media URL.
        '--print', '%(is_live)s',
        '--print', 'urls',
        url,
      ]);

      let stdout = '';
      let stderr = '';

      ytdlp.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      ytdlp.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

      const exitCode = await new Promise((resolve, reject) => {
        // Without this the promise can hang forever — and because the slot is
        // only released in the finally below, four stalled runs take the whole
        // audio pipeline down until the process is restarted.
        const timer = setTimeout(() => {
          ytdlp.kill('SIGKILL');
          reject(new Error(`yt-dlp timed out after ${Math.round(YTDLP_TIMEOUT_MS / 1000)}s`));
        }, YTDLP_TIMEOUT_MS);
        ytdlp.once('error', (spawnErr) => {
          clearTimeout(timer);
          reject(spawnErr);
        });
        ytdlp.once('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });

      // "%(is_live)s" first, then the media URL.
      const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      const isLive = lines[0] === 'True';
      const audioUrl = lines[1] || '';

      if (exitCode !== 0 || !audioUrl) {
        markUnplayable(videoId);
        const err = new Error('Failed to get audio URL');
        err.details = stderr;
        throw err;
      }

      audioUrlCache.set(videoId, {
        audioUrl,
        isLive,
        expiresAt: Date.now() + AUDIO_URL_TTL_MS,
      });
      pruneAudioUrlCache();

      return { audioUrl, isLive, fromCache: false };
    } finally {
      releaseYtdlpSlot();
    }
  })().finally(() => {
    inflightAudioUrlResolves.delete(videoId);
  });

  inflightAudioUrlResolves.set(videoId, resolvePromise);
  return resolvePromise;
}

export function warmYoutubeQueueAhead(queue, currentIndex, count = 4) {
  if (!Array.isArray(queue) || queue.length === 0) return;
  const startIndex = Math.max(0, Number(currentIndex ?? -1) + 1);
  const ids = queue
    .slice(startIndex, startIndex + count)
    .filter((track) => track?.service === 'youtube' && track?.id)
    .map((track) => track.id);

  for (const videoId of ids) {
    // Don't burn a yt-dlp slot re-warming something known to be broken.
    if (isKnownUnplayable(videoId)) continue;
    resolveAudioUrl(videoId).catch(() => {
      // Best-effort warmup only; regular playback path still handles failures.
    });
  }
}

// Pull a video id out of any common YouTube URL form. Returns null for non-URLs
// (plain keyword searches) so callers fall through to the normal search path.
//   https://www.youtube.com/watch?v=ID   /  &v=ID
//   https://youtu.be/ID
//   https://www.youtube.com/shorts/ID  /  /embed/ID  /  /live/ID
//   https://music.youtube.com/watch?v=ID
function extractYouTubeVideoId(input) {
  const text = String(input || '').trim();
  if (!/youtu\.?be/i.test(text)) return null;
  let url;
  try {
    url = new URL(text.startsWith('http') ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, '');
  let id = null;
  if (host === 'youtu.be') {
    id = url.pathname.split('/')[1];
  } else if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
    id = url.searchParams.get('v');
    if (!id) {
      const m = /^\/(?:shorts|embed|live|v)\/([^/?#]+)/.exec(url.pathname);
      if (m) id = m[1];
    }
  }
  return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
}

// Look up a single video by id via the YouTube Data API and shape it like a
// search result. Used when the user pastes a YouTube URL into the search bar.
async function lookupYouTubeVideo(videoId) {
  const { data } = await axios.get('https://www.googleapis.com/youtube/v3/videos', {
    params: { part: 'snippet', id: videoId, key: YOUTUBE_API_KEY },
  });
  const item = data.items?.[0];
  if (!item) return null;
  return {
    id: videoId,
    title: decodeHtmlEntities(item.snippet.title),
    artist: decodeHtmlEntities(item.snippet.channelTitle),
    thumbnail: proxiedThumb(
      item.snippet.thumbnails.medium?.url || item.snippet.thumbnails.default?.url
    ),
    service: 'youtube',
  };
}

// ── Playlist import ─────────────────────────────────────────────────────────
// A pasted YouTube or YouTube Music playlist link becomes one of the listener's
// saved playlists. This reads the playlist through the Data API — 1 quota unit per
// 50 songs, against 100 for a single search — rather than running yt-dlp, which
// would hold an extraction slot that playback needs.
//
// Capped: a playlist can hold 5,000 songs, the saved copy lives in browser
// localStorage, and the queue-memory feature already stops at 300.
const MAX_IMPORT_TRACKS = 500;

// Account playlists the API cannot see without signing in to that account. They
// answer "not found", which would read as a typo, so name them instead.
const ACCOUNT_ONLY_LISTS = { LL: 'Liked videos', LM: 'Liked music', WL: 'Watch later' };

// Accepts what people actually copy:
//   https://music.youtube.com/playlist?list=ID
//   https://www.youtube.com/playlist?list=ID
//   https://www.youtube.com/watch?v=VIDEO&list=ID      (a video playing in a playlist)
//   https://music.youtube.com/browse/VLID              (YouTube Music's album/playlist page)
// Only a validated id leaves this function; the URL itself is never fetched.
export function extractYouTubePlaylistId(input) {
  const text = String(input || '').trim();
  if (!/youtu\.?be/i.test(text)) return null;
  let url;
  try {
    url = new URL(text.startsWith('http') ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m)\./, '');
  if (host !== 'youtu.be' && !host.endsWith('youtube.com')) return null;
  let id = url.searchParams.get('list');
  if (!id) {
    const m = /^\/browse\/VL([^/?#]+)/.exec(url.pathname);
    if (m) id = m[1];
  }
  return id && /^[A-Za-z0-9_-]{2,64}$/.test(id) ? id : null;
}

// YouTube Music credits most songs to auto-generated "<Artist> - Topic" channels.
function cleanArtist(channelTitle) {
  return decodeHtmlEntities(String(channelTitle || '')).replace(/ - Topic$/, '');
}

function playlistApiError(err) {
  const status = err.response?.status;
  const reason = err.response?.data?.error?.errors?.[0]?.reason;
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
    return { status: 503, error: "YouTube's daily request limit for this app has been reached. Try again tomorrow." };
  }
  // Not found, or a private playlist (403 playlistForbidden): the caller explains.
  if (status === 404 || reason === 'playlistNotFound' || reason === 'playlistForbidden') return null;
  return { status: 502, error: 'YouTube did not answer. Please try again.' };
}

youtubeRouter.get('/playlist', async (req, res) => {
  const playlistId = extractYouTubePlaylistId(req.query.url);
  if (!playlistId) {
    return res.status(400).json({ error: "That doesn't look like a YouTube playlist link — it should contain list=…" });
  }
  const notFound = () =>
    res.status(404).json({
      error: ACCOUNT_ONLY_LISTS[playlistId]
        ? `"${ACCOUNT_ONLY_LISTS[playlistId]}" is private to your Google account. Copy those songs into a public or unlisted playlist and import that link instead.`
        : "Couldn't find that playlist. Only public and unlisted playlists can be imported — private ones need to be shared first.",
    });
  // Known account-only lists can't succeed, so don't spend quota finding that out.
  if (ACCOUNT_ONLY_LISTS[playlistId]) return notFound();

  let meta;
  try {
    const { data } = await axios.get('https://www.googleapis.com/youtube/v3/playlists', {
      params: { part: 'snippet,contentDetails', id: playlistId, key: YOUTUBE_API_KEY },
    });
    meta = data.items?.[0];
  } catch (err) {
    const mapped = playlistApiError(err);
    if (!mapped) return notFound();
    console.error('Playlist lookup error:', err.response?.data || err.message);
    return res.status(mapped.status).json({ error: mapped.error });
  }
  if (!meta) return notFound();

  const tracks = [];
  let skipped = 0;
  let pageToken;
  let truncated = false;
  // YouTube Music's curated lists (RDCLAK…) page badly: after the real entries
  // the API keeps returning the same ones with a page token that never runs out,
  // which filled a 52-song list up to the import cap with repeats. Track entries
  // by playlist-item id — not video id, since a playlist may hold a song twice on
  // purpose — and stop at the first page that adds nothing new.
  const seenEntries = new Set();
  try {
    do {
      const { data } = await axios.get('https://www.googleapis.com/youtube/v3/playlistItems', {
        params: { part: 'snippet,status', playlistId, maxResults: 50, pageToken, key: YOUTUBE_API_KEY },
      });
      let newEntries = 0;
      for (const item of data.items || []) {
        if (seenEntries.has(item.id)) continue;
        seenEntries.add(item.id);
        newEntries++;
        const s = item.snippet || {};
        const videoId = s.resourceId?.videoId;
        const privacy = item.status?.privacyStatus;
        // Deleted and private entries stay in a playlist as placeholders with no
        // owner; they can never play, so leave them out and say how many.
        if (
          !/^[a-zA-Z0-9_-]{11}$/.test(videoId || '') ||
          privacy === 'private' ||
          privacy === 'privacyStatusUnspecified' ||
          !s.videoOwnerChannelTitle
        ) {
          skipped++;
          continue;
        }
        if (tracks.length >= MAX_IMPORT_TRACKS) {
          truncated = true;
          break;
        }
        tracks.push({
          id: videoId,
          title: decodeHtmlEntities(s.title),
          artist: cleanArtist(s.videoOwnerChannelTitle),
          thumbnail: proxiedThumb(s.thumbnails?.medium?.url || s.thumbnails?.default?.url),
          service: 'youtube',
        });
      }
      pageToken = newEntries > 0 ? data.nextPageToken : undefined;
      const total = data.pageInfo?.totalResults;
      if (Number.isFinite(total) && seenEntries.size >= total) pageToken = undefined;
    } while (pageToken && !truncated);
  } catch (err) {
    const mapped = playlistApiError(err);
    if (!mapped) return notFound();
    console.error('Playlist items error:', err.response?.data || err.message);
    return res.status(mapped.status).json({ error: mapped.error });
  }

  res.json({
    id: playlistId,
    title: decodeHtmlEntities(meta.snippet?.title) || 'Imported playlist',
    total: meta.contentDetails?.itemCount ?? tracks.length + skipped,
    tracks,
    skipped,
    truncated,
    limit: MAX_IMPORT_TRACKS,
  });
});

youtubeRouter.get('/search', async (req, res) => {
  const { q } = req.query;
  if (!q) return res.status(400).json({ error: 'Query required' });

  // If the query is a YouTube URL, resolve that exact video instead of searching.
  const pastedVideoId = extractYouTubeVideoId(q);
  if (pastedVideoId) {
    try {
      const video = await lookupYouTubeVideo(pastedVideoId);
      return res.json(video ? [video] : []);
    } catch (err) {
      console.error('YouTube video lookup error:', err.response?.data || err.message);
      return res.status(500).json({ error: 'YouTube lookup failed' });
    }
  }

  try {
    const { data } = await axios.get('https://www.googleapis.com/youtube/v3/search', {
      params: {
        part: 'snippet',
        q: String(q),
        type: 'video',
        videoCategoryId: '10', // Music
        // A few extra to absorb the non-video items filtered out below, so a full
        // page of 25 still comes back.
        maxResults: 30,
        key: YOUTUBE_API_KEY,
      },
    });

    const results = data.items
      // Despite type=video, YouTube slips in channel results, which have no
      // videoId. Those rendered as rows that silently did nothing when added.
      .filter((item) => item?.id?.videoId)
      .slice(0, 25)
      .map((item) => ({
        id: item.id.videoId,
        title: decodeHtmlEntities(item.snippet.title),
        artist: decodeHtmlEntities(item.snippet.channelTitle),
        thumbnail: proxiedThumb(
          item.snippet.thumbnails.medium?.url || item.snippet.thumbnails.default?.url
        ),
        service: 'youtube',
      }));

    res.json(results);
  } catch (err) {
    console.error('YouTube search error:', err.response?.data);
    res.status(500).json({ error: 'YouTube search failed' });
  }
});

// ── Recommendations ─────────────────────────────────────────────────────────
// The client keeps each listener's taste on their own device (client/src/
// tasteProfile.js) and sends only up to three seed song ids. For each seed the
// server returns YouTube's own "Mix" for that song — the radio playlist YouTube
// builds from one track — and the client does the ranking. Nothing about the
// listener is stored here; the cache below is keyed by song id alone.
//
// The Data API refuses Mix playlists (playlistItems → 400), so they come from
// yt-dlp, which costs no API quota. Mix lookups get their own small pool rather
// than sharing the playback limiter: a burst of them must never delay a song
// starting to play.
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const MAX_RECOMMEND_SEEDS = 3;
const MIX_ENTRIES = 30;
const MIX_TTL_MS = 24 * 60 * 60 * 1000;
const MIX_FAILURE_TTL_MS = 10 * 60 * 1000;
const MIX_CACHE_MAX = 500;
const MIX_TIMEOUT_MS = 20000;
const MAX_CONCURRENT_MIX = 2;
// Past this many queued lookups, refuse rather than pile up yt-dlp runs.
const MAX_MIX_WAITERS = 20;
// Hour-long compilations and live streams are not songs to recommend.
const MAX_RECOMMEND_DURATION_S = 15 * 60;

const mixCache = new Map(); // seedId → { tracks, expiresAt } (tracks null = recent failure)
const inflightMixes = new Map();
let activeMixCount = 0;
const mixWaiters = [];

function acquireMixSlot() {
  if (activeMixCount < MAX_CONCURRENT_MIX) {
    activeMixCount++;
    return Promise.resolve();
  }
  if (mixWaiters.length >= MAX_MIX_WAITERS) {
    return Promise.reject(new Error('Too many recommendation lookups at once'));
  }
  return new Promise((resolve) => mixWaiters.push(resolve));
}

function releaseMixSlot() {
  const next = mixWaiters.shift();
  if (next) next(); // slot passes straight to the next waiter
  else activeMixCount--;
}

function pruneMixCache() {
  if (mixCache.size <= MIX_CACHE_MAX) return;
  const now = Date.now();
  for (const [id, entry] of mixCache) {
    if (entry.expiresAt <= now) mixCache.delete(id);
  }
  // Still too big: drop the oldest insertions (Map keeps insertion order).
  for (const id of mixCache.keys()) {
    if (mixCache.size <= MIX_CACHE_MAX) break;
    mixCache.delete(id);
  }
}

// Lyric re-uploads are credited to whoever uploaded them ("MOSHPIT"), and VEVO
// channels to "ArtistVEVO". When the channel isn't named in the title, a title of
// the form "Artist - Song" names the real artist.
function artistFromMixEntry(entry) {
  const channel = cleanArtist(entry.channel || entry.uploader || '').trim();
  const title = String(entry.title || '');
  const dashed = title.match(/^(.+?)\s+[-–—]\s+.+$/);
  if (dashed && (!channel || !title.toLowerCase().includes(channel.toLowerCase()))) {
    return dashed[1].trim();
  }
  return channel;
}

function mixEntryToTrack(entry) {
  return {
    id: entry.id,
    title: String(entry.title || ''),
    artist: artistFromMixEntry(entry),
    thumbnail: proxiedThumb(`https://i.ytimg.com/vi/${entry.id}/mqdefault.jpg`),
    service: 'youtube',
  };
}

async function fetchMix(seedId) {
  await acquireMixSlot();
  try {
    const ytdlp = spawn(YTDLP_BIN, [
      '--flat-playlist',
      '--no-warnings',
      '--playlist-end', String(MIX_ENTRIES),
      '-J',
      `https://www.youtube.com/watch?v=${seedId}&list=RD${seedId}`,
    ]);
    let stdout = '';
    let stderr = '';
    ytdlp.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 5 * 1024 * 1024) ytdlp.kill('SIGKILL'); // a Mix is ~60 KB
    });
    ytdlp.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ytdlp.kill('SIGKILL');
        reject(new Error(`yt-dlp Mix lookup timed out after ${Math.round(MIX_TIMEOUT_MS / 1000)}s`));
      }, MIX_TIMEOUT_MS);
      ytdlp.once('error', (err) => { clearTimeout(timer); reject(err); });
      ytdlp.once('close', (code) => { clearTimeout(timer); resolve(code); });
    });
    if (exitCode !== 0) throw new Error(`yt-dlp exited ${exitCode}: ${stderr.trim().split('\n').pop() || ''}`);

    const entries = JSON.parse(stdout)?.entries;
    if (!Array.isArray(entries)) throw new Error('yt-dlp returned no Mix entries');
    return entries
      .filter((e) =>
        e && VIDEO_ID_RE.test(String(e.id || '')) &&
        e.id !== seedId && // a Mix starts with its own seed
        e.live_status !== 'is_live' && e.live_status !== 'is_upcoming' &&
        Number.isFinite(e.duration) && e.duration > 0 && e.duration <= MAX_RECOMMEND_DURATION_S
      )
      .map(mixEntryToTrack);
  } finally {
    releaseMixSlot();
  }
}

// Cached Mix for a seed. Resolves to [] for a seed that failed recently (deleted,
// private, region-blocked) instead of re-running yt-dlp on every request.
function getMix(seedId) {
  const cached = mixCache.get(seedId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.tracks ? Promise.resolve(cached.tracks) : Promise.reject(new Error('Mix failed recently'));
  }
  const existing = inflightMixes.get(seedId);
  if (existing) return existing;

  const promise = fetchMix(seedId)
    .then((tracks) => {
      mixCache.set(seedId, { tracks, expiresAt: Date.now() + MIX_TTL_MS });
      pruneMixCache();
      return tracks;
    })
    .catch((err) => {
      // Only remember real failures, not "the pool was full right now".
      if (!/Too many recommendation lookups/.test(err.message)) {
        mixCache.set(seedId, { tracks: null, expiresAt: Date.now() + MIX_FAILURE_TTL_MS });
        pruneMixCache();
      }
      throw err;
    })
    .finally(() => inflightMixes.delete(seedId));
  inflightMixes.set(seedId, promise);
  return promise;
}

youtubeRouter.get('/recommend', async (req, res) => {
  const seeds = [...new Set(String(req.query.seeds || '').split(',').map((s) => s.trim()))]
    .filter((id) => VIDEO_ID_RE.test(id))
    .slice(0, MAX_RECOMMEND_SEEDS);
  if (seeds.length === 0) return res.status(400).json({ error: 'seeds required' });

  const settled = await Promise.allSettled(seeds.map(getMix));
  const mixes = {};
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled') mixes[seeds[i]] = result.value;
    else console.warn(`Mix lookup failed for ${seeds[i]}: ${result.reason?.message}`);
  });
  res.set('Cache-Control', 'no-store');
  if (Object.keys(mixes).length === 0) {
    return res.status(502).json({ error: 'Recommendations are unavailable right now' });
  }
  res.json({ mixes });
});

// Serve a live broadcast as continuous audio the <audio> element can play.
// Range requests are meaningless here (there is no end and no seeking), so this
// answers 200 with an open-ended body rather than 206.
async function streamLiveAudio(req, res, videoId) {
  const { audioUrl } = await resolveAudioUrl(videoId);

  res.status(200);
  res.setHeader('Content-Type', 'audio/aac');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Accept-Ranges', 'none');

  const ffmpeg = spawn(FFMPEG_BIN, [
    '-loglevel', 'error',
    '-i', audioUrl,
    '-vn',              // drop the video track
    '-c:a', 'copy',     // no re-encode; the HLS audio is already AAC
    '-f', 'adts',       // a container the browser can start playing mid-stream
    'pipe:1',
  ]);

  let stderr = '';
  ffmpeg.stderr.on('data', (chunk) => { stderr += chunk.toString().slice(0, 2000); });
  ffmpeg.on('error', (err) => {
    console.error(`ffmpeg failed for live ${videoId}:`, err.message);
    if (!res.headersSent) res.status(502).json({ error: 'Live audio unavailable' });
    else res.end();
  });
  ffmpeg.on('close', (code) => {
    if (code && code !== 0 && stderr) {
      console.error(`ffmpeg exited ${code} for live ${videoId}: ${stderr.trim().slice(0, 300)}`);
    }
    res.end();
  });

  // A live remux runs until the listener leaves; without this the process would
  // outlive the request and accumulate.
  const stop = () => { if (!ffmpeg.killed) ffmpeg.kill('SIGKILL'); };
  req.on('close', stop);
  res.on('close', stop);

  ffmpeg.stdout.pipe(res);
}

youtubeRouter.get('/audio/:videoId', async (req, res) => {
  const { videoId } = req.params;
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(String(videoId || ''))) {
    return res.status(400).json({ error: 'Invalid video id' });
  }

  // ?fresh=1 forces a new yt-dlp run (used by the client after a playback error).
  if (req.query.fresh === '1') {
    audioUrlCache.delete(videoId);
    // An explicit retry from the player should get a real attempt, not the
    // remembered failure.
    unplayableCache.delete(videoId);
  }

  try {
    // Proxy the audio stream from YouTube to the client
    const headers = {};
    if (req.headers.range) {
      headers.Range = req.headers.range;
    }

    // A live stream is an HLS playlist of muxed A/V segments, so it can't be proxied
    // as bytes the way a progressive file can. Remux it to a continuous AAC stream
    // and drop the video: -c:a copy means no re-encoding, so this costs very little.
    const { isLive } = await resolveAudioUrl(videoId);
    if (isLive) return streamLiveAudio(req, res, videoId);

    const openUpstream = async () => {
      const { audioUrl } = await resolveAudioUrl(videoId);
      return axios.get(audioUrl, {
        responseType: 'stream',
        headers,
        // Long tracks can exceed 30s; disable axios timeout for streaming.
        timeout: 0,
      });
    };

    let response;
    try {
      response = await openUpstream();
    } catch (err) {
      // A signed URL that has expired (or been invalidated) answers 403/410. The
      // browser re-requests ranges throughout a track, so this lands mid-song and
      // the player sees a broken stream. Re-resolve once and carry on — the
      // listener shouldn't hear anything at all.
      if (err?.response?.status !== 403 && err?.response?.status !== 410) throw err;
      console.warn(`Audio URL for ${videoId} rejected (${err.response.status}); re-resolving`);
      audioUrlCache.delete(videoId);
      response = await openUpstream();
    }

    // Forward status and relevant headers
    res.status(response.status);
    const forward = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
    for (const h of forward) {
      if (response.headers[h]) res.setHeader(h, response.headers[h]);
    }
    // Allow browsers to cache the audio response so prefetched tracks are served
    // instantly from the browser cache on the next request to the same URL.
    res.setHeader('Cache-Control', 'private, max-age=3600');

    response.data.on('error', (err) => {
      if (err.code === 'ERR_STREAM_PREMATURE_CLOSE' || err.message === 'aborted') return;
      console.error('YouTube audio stream error:', err.message);
      if (!res.headersSent) res.status(502).end('Audio stream failed');
    });

    // Stop pulling from upstream when the client disconnects.
    req.on('close', () => {
      if (!response.data.destroyed) {
        response.data.destroy();
      }
    });

    response.data.pipe(res);
  } catch (err) {
    // Evict the cached URL if YouTube rejected it — forces a fresh yt-dlp run next request.
    if (err?.response?.status === 403 || err?.response?.status === 410) {
      audioUrlCache.delete(videoId);
    }
    if (err?.code === 'ENOENT') {
      console.error('yt-dlp not found:', err.message);
      return res.status(502).json({ error: 'Audio extraction tool not available' });
    }
    if (err?.details) {
      console.error('yt-dlp error:', err.details);
      return res.status(502).json({ error: 'Failed to get audio URL' });
    }
    console.error('YouTube audio route error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'YouTube audio failed' });
  }
});

youtubeRouter.get('/resolve/:videoId', async (req, res) => {
  const { videoId } = req.params;
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(String(videoId || ''))) {
    return res.status(400).json({ error: 'Invalid video id' });
  }

  try {
    const result = await resolveAudioUrl(videoId);
    res.json({ ok: true, fromCache: result.fromCache });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      console.error('yt-dlp not found:', err.message);
      return res.status(502).json({ error: 'Audio extraction tool not available' });
    }
    if (err?.details) {
      console.error('yt-dlp resolve error:', err.details);
      return res.status(502).json({ error: 'Failed to resolve audio URL' });
    }
    console.error('YouTube resolve route error:', err.message);
    res.status(500).json({ error: 'YouTube resolve failed' });
  }
});
