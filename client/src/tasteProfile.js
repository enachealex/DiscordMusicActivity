// What this device's listener searches for and picks, kept for recommendations.
//
// localStorage, deliberately not cookies — the same choice as queueMemory.js: a
// cookie rides along on every request to the server, while localStorage never
// leaves the device. The server is only ever sent up to three seed song ids (see
// chooseSeeds); search text and the ranking below stay here.
//
// "Per listener" therefore means per device: the website, the Android app and the
// Discord activity each learn on their own.

const STORAGE_KEY = 'taste-profile-v1';
const MAX_SEARCHES = 100;
const MAX_PICKS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
// Something from two weeks ago counts half as much as today.
const HALF_LIFE_MS = 14 * DAY_MS;
const SEED_POOL = 12;
export const SEED_COUNT = 3;
export const RECOMMENDATION_COUNT = 20;
const PER_ARTIST_CAP = 2;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const listeners = new Set();

function emptyProfile() {
  return { searches: [], picks: [] };
}

export function loadTasteProfile() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    return {
      searches: Array.isArray(data?.searches) ? data.searches.filter((s) => s && typeof s.q === 'string') : [],
      picks: Array.isArray(data?.picks) ? data.picks.filter((p) => p && VIDEO_ID_RE.test(String(p.id))) : [],
    };
  } catch {
    return emptyProfile();
  }
}

function saveTasteProfile(profile) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // Storage blocked or full: recommendations just don't learn this time.
  }
  listeners.forEach((fn) => fn());
}

/** Subscribe to changes; returns an unsubscribe function. */
export function onTasteProfileChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** A search the listener actually ran (not a pasted link). */
export function recordSearch(query) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (q.length < 2 || /^https?:\/\//i.test(q) || /youtu\.?be/i.test(q)) return;
  const profile = loadTasteProfile();
  profile.searches.push({ q, t: Date.now() });
  profile.searches = profile.searches.slice(-MAX_SEARCHES);
  saveTasteProfile(profile);
}

/** A song the listener chose from search results or recommendations. */
export function recordPick(track) {
  if (!track || (track.service && track.service !== 'youtube')) return;
  const id = String(track.id || '');
  if (!VIDEO_ID_RE.test(id)) return;
  const profile = loadTasteProfile();
  profile.picks.push({
    id,
    title: String(track.title || '').slice(0, 200),
    artist: String(track.artist || '').slice(0, 100),
    t: Date.now(),
  });
  profile.picks = profile.picks.slice(-MAX_PICKS);
  saveTasteProfile(profile);
}

export function clearTasteProfile() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing stored, or storage blocked — either way there's nothing to clear.
  }
  listeners.forEach((fn) => fn());
}

export function hasTasteHistory(profile = loadTasteProfile()) {
  return profile.picks.length > 0;
}

/** Cheap fingerprint, to tell whether recommendations are out of date. */
export function tasteProfileVersion(profile = loadTasteProfile()) {
  const last = profile.picks[profile.picks.length - 1];
  return `${profile.picks.length}:${profile.searches.length}:${last?.t || 0}`;
}

function decay(t, now) {
  return Math.pow(0.5, Math.max(0, now - Number(t || 0)) / HALF_LIFE_MS);
}

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// The same song uploaded twice ("Numb (Official Video)" and "Numb [Lyrics]") is one
// recommendation, not two.
const TITLE_NOISE =
  /\b(official|music|video|audio|lyrics?|lyric|visualizer|hd|hq|4k|remaster(ed)?|explicit|clean|upgrade|mv|full|version|ft|feat)\b/g;
function songKey(track) {
  const artist = normalize(track.artist);
  let title = String(track.title || '').replace(/[([{][^)\]}]*[)\]}]/g, ' ');
  title = normalize(title).replace(TITLE_NOISE, ' ');
  if (artist) title = title.split(artist).join(' ');
  return `${artist}|${title.replace(/\s+/g, ' ').trim()}`;
}

/**
 * A song's title for the reason line: no "(Official Video)"-style decorations,
 * and without the artist's name when the title carries it ("Artist - Song" or
 * "Song – Artist") — a phone has room for about two short lines.
 */
export function shortTitle(title, artist = '') {
  const cleaned = String(title || '')
    .replace(/[([{][^)\]}]*[)\]}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const name = String(artist || '').trim().toLowerCase();
  if (name) {
    const dashed = cleaned.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (dashed) {
      if (dashed[1].trim().toLowerCase() === name) return dashed[2].trim();
      if (dashed[2].trim().toLowerCase() === name) return dashed[1].trim();
    }
  }
  return cleaned || String(title || '');
}

/**
 * Up to SEED_COUNT songs to base recommendations on: drawn from the listener's
 * most-weighted picks (recent and repeated weigh more), with some randomness so
 * the list changes from visit to visit and on Refresh.
 */
export function chooseSeeds(profile = loadTasteProfile(), count = SEED_COUNT, random = Math.random) {
  const now = Date.now();
  const byId = new Map();
  for (const pick of profile.picks) {
    const entry = byId.get(pick.id) || { id: pick.id, title: pick.title, artist: pick.artist, weight: 0 };
    entry.weight += decay(pick.t, now);
    entry.title = pick.title || entry.title;
    entry.artist = pick.artist || entry.artist;
    byId.set(pick.id, entry);
  }
  const pool = [...byId.values()].sort((a, b) => b.weight - a.weight).slice(0, SEED_POOL);
  const seeds = [];
  while (seeds.length < count && pool.length > 0) {
    const total = pool.reduce((sum, s) => sum + s.weight, 0);
    let roll = random() * total;
    let index = pool.findIndex((s) => (roll -= s.weight) <= 0);
    if (index === -1) index = pool.length - 1;
    seeds.push(pool.splice(index, 1)[0]);
  }
  return seeds;
}

/**
 * Rank the songs from each seed's Mix into the final list.
 *   - a song near the top of a Mix, from a heavily weighted seed, scores more;
 *   - a song in several seeds' Mixes adds those scores up;
 *   - artists the listener picks or searches for get a boost;
 *   - songs they have already added (anything still in the history) are left out —
 *     the point is something new;
 *   - at most PER_ARTIST_CAP songs per artist.
 * Each result carries `reason`: the seed that contributed most.
 */
export function rankRecommendations(mixes, seeds, profile = loadTasteProfile()) {
  const now = Date.now();
  const exclude = new Set(seeds.map((s) => s.id));
  const excludeKeys = new Set();
  for (const pick of profile.picks) {
    exclude.add(pick.id);
    excludeKeys.add(songKey(pick));
  }

  const artistWeight = new Map();
  for (const pick of profile.picks) {
    const artist = normalize(pick.artist);
    if (artist) artistWeight.set(artist, (artistWeight.get(artist) || 0) + decay(pick.t, now));
  }
  const searches = profile.searches.map((s) => ({ q: ` ${normalize(s.q)} `, w: decay(s.t, now) }));
  const searchBoostCache = new Map();
  function artistAffinity(artist) {
    if (!artist) return 0;
    if (!searchBoostCache.has(artist)) {
      // An artist the listener types into search counts, even with no pick yet.
      const searched = artist.length >= 3
        ? searches.reduce((sum, s) => sum + (s.q.includes(` ${artist} `) ? s.w * 0.5 : 0), 0)
        : 0;
      searchBoostCache.set(artist, (artistWeight.get(artist) || 0) + searched);
    }
    return searchBoostCache.get(artist);
  }

  const maxSeedWeight = Math.max(...seeds.map((s) => s.weight), 1e-9);
  const candidates = new Map();
  for (const seed of seeds) {
    const mix = Array.isArray(mixes?.[seed.id]) ? mixes[seed.id] : [];
    const seedWeight = seed.weight / maxSeedWeight;
    mix.forEach((track, position) => {
      if (!track || exclude.has(track.id)) return;
      const key = songKey(track);
      if (excludeKeys.has(key)) return;
      const contribution = seedWeight * (1 - position / (mix.length + 5));
      const entry = candidates.get(key) || { track, score: 0, best: 0, reason: seed };
      entry.score += contribution;
      if (contribution > entry.best) {
        entry.best = contribution;
        entry.reason = seed;
      }
      candidates.set(key, entry);
    });
  }

  const ranked = [...candidates.values()]
    .map((entry) => {
      const affinity = artistAffinity(normalize(entry.track.artist));
      return { ...entry, score: entry.score + 0.4 * (1 - Math.exp(-affinity)) };
    })
    .sort((a, b) => b.score - a.score);

  const perArtist = new Map();
  const out = [];
  for (const entry of ranked) {
    const artist = normalize(entry.track.artist) || entry.track.id;
    const count = perArtist.get(artist) || 0;
    if (count >= PER_ARTIST_CAP) continue;
    perArtist.set(artist, count + 1);
    out.push({ ...entry.track, reason: `Because you added ${shortTitle(entry.reason.title, entry.reason.artist) || 'a song you liked'}` });
    if (out.length >= RECOMMENDATION_COUNT) break;
  }
  return out;
}
