import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import axios from 'axios';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs/promises';
import { spotifyRouter, handleSpotifyCallback, attachSpotifySignIn } from './spotify.js';
import { youtubeRouter, warmYoutubeQueueAhead } from './youtube.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '../.env'), quiet: true });

const playlistsDir = join(__dirname, 'playlists');
// Deleted-song history is kept for a month. The entry cap moved with it: pruning
// takes the most recent N *within* the window, so leaving the cap at 500 while
// stretching the window to 30 days would just mean a busy room silently lost the
// older weeks it was promised.
const parsedHistoryRetentionDays = Number.parseInt(process.env.HISTORY_RETENTION_DAYS || '30', 10);
const HISTORY_RETENTION_DAYS = Number.isFinite(parsedHistoryRetentionDays) && parsedHistoryRetentionDays > 0
  ? parsedHistoryRetentionDays
  : 30;
const parsedHistoryMaxEntries = Number.parseInt(process.env.HISTORY_MAX_ENTRIES || '2000', 10);
const HISTORY_MAX_ENTRIES = Number.isFinite(parsedHistoryMaxEntries) && parsedHistoryMaxEntries > 0
  ? parsedHistoryMaxEntries
  : 2000;
const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

// Ensure playlists directory exists
try {
  await fs.mkdir(playlistsDir, { recursive: true });
} catch (err) {
  console.error('Failed to create playlists directory:', err);
}

const app = express();
const httpServer = createServer(app);
export const io = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

app.use(cors());
app.use(express.json());

// In production the Vite dev proxy is gone, so /api/* → /* rewrite keeps
// client-side fetch paths like /api/discord/token working unchanged.
app.use((req, _res, next) => {
  if (req.path.startsWith('/api/')) {
    req.url = '/' + req.url.slice(5); // strip leading '/api'
  }
  next();
});

// Spotify OAuth routes
app.use('/spotify', spotifyRouter);

// Spotify OAuth callback — must match the Redirect URI set in Spotify dashboard
app.get('/callback', handleSpotifyCallback);

// YouTube search routes
app.use('/youtube', youtubeRouter);

// Thumbnail proxy to keep image loads same-origin inside Discord Activity iframe.
app.get('/media/thumb', async (req, res) => {
  const src = String(req.query.src || '');
  if (!src) return res.status(400).send('Missing src');

  let parsed;
  try {
    parsed = new URL(src);
  } catch {
    return res.status(400).send('Invalid src');
  }

  const host = parsed.hostname.toLowerCase();
  const allowedHosts = [
    'i.ytimg.com',
    'yt3.ggpht.com',
    'lh3.googleusercontent.com',
    'i.scdn.co',
    'mosaic.scdn.co',
  ];
  if (!allowedHosts.includes(host)) {
    return res.status(403).send('Host not allowed');
  }

  try {
    const response = await axios.get(parsed.toString(), {
      responseType: 'arraybuffer',
      timeout: 8000,
      headers: { 'User-Agent': 'DiscordMusicActivity/1.0' },
    });

    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (response.headers['content-type']) {
      res.setHeader('Content-Type', response.headers['content-type']);
    } else {
      res.setHeader('Content-Type', 'image/jpeg');
    }
    res.send(Buffer.from(response.data));
  } catch (err) {
    console.error('Thumbnail proxy error:', err.response?.status || err.message);
    res.status(502).send('Thumbnail fetch failed');
  }
});

// Only the token exchange below needs these, and only a launch inside Discord reaches it —
// the web and Listen Together flows never do — so a missing value used to go unnoticed for
// weeks. Name it at startup instead.
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const missingDiscordEnv = [
  !DISCORD_CLIENT_ID && 'DISCORD_CLIENT_ID',
  !DISCORD_CLIENT_SECRET && 'DISCORD_CLIENT_SECRET',
].filter(Boolean);
if (missingDiscordEnv.length) {
  console.warn(`Discord Activity login is disabled: ${missingDiscordEnv.join(' and ')} not set in .env`);
}

// Discord OAuth token exchange — required by the Embedded App SDK
app.post('/discord/token', async (req, res) => {
  // Express 5 leaves req.body undefined when no body was parsed (4 gave {}).
  const { code } = req.body ?? {};
  if (!code) return res.status(400).json({ error: 'Code required' });

  // Without this, URLSearchParams sends the literal string "undefined" and Discord answers
  // with an unhelpful 'Value "undefined" is not snowflake'.
  if (missingDiscordEnv.length) {
    console.error(`Discord token exchange refused: ${missingDiscordEnv.join(' and ')} not set in .env`);
    return res.status(503).json({ error: 'Discord login is not configured on the server' });
  }

  try {
    const response = await axios.post(
      'https://discord.com/api/oauth2/token',
      new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
    res.json({ access_token: response.data.access_token });
  } catch (err) {
    console.error('Discord token exchange failed:', err.response?.status, err.response?.data ?? err.message);
    res.status(500).json({ error: 'Discord auth failed' });
  }
});

// ────────────────────────────────────────────────
// Room state  (channelId → room object)
// ────────────────────────────────────────────────
const rooms = new Map();

// Pending DJ-claim requests  (channelId → { claimerId, claimerUsername, timer, claimerSocketId })
const pendingClaims = new Map();

// Ephemeral rooms (web "solo" sessions and "Listen Together" rooms) are kept only in
// memory: they skip disk persistence and are deleted when the last socket leaves. Discord
// voice-channel rooms use numeric snowflake keys and stay persistent as before. So do LAN
// Party voice-channel rooms ("lanparty:<id>"): the queue belongs to the channel, not to
// whoever happens to be in it, and is still there after everyone has left.
function isEphemeralRoom(channelId) {
  return channelId.startsWith('solo:') || channelId.startsWith('lt:');
}

// The room key comes straight from the browser, and for a persistent room it becomes a
// file name under playlists/. So a persistent key has to be one of the shapes a real
// client sends — anything else (a path, a made-up namespace) is refused at connect
// rather than read from or written to disk:
//   discord:<channel id>   the Discord activity (a snowflake; older builds could send
//                          the launch's instance id, hence letters and dashes)
//   <snowflake>            the bare channel id the earliest Discord builds sent
//   lanparty:<32 hex>      a LAN Party voice channel. The id is an HMAC LAN Party
//                          computes per app and channel, and knowing it is the only way
//                          into the room — it is held to that exact shape so nobody can
//                          mint a persistent room under this prefix with a key of their
//                          own choosing.
// Ephemeral keys never touch the disk and are left as free-form as they always were.
const PERSISTENT_ROOM_KEY = /^(?:discord:[A-Za-z0-9_-]{1,64}|[0-9]{1,32}|lanparty:[0-9a-f]{32})$/;

function isAcceptableRoomKey(channelId) {
  // A repeated query parameter arrives as an array, not a string.
  if (typeof channelId !== 'string') return false;
  return isEphemeralRoom(channelId) || PERSISTENT_ROOM_KEY.test(channelId);
}

function warmUpcomingTracks(room) {
  if (!room || room.currentService !== 'youtube') return;
  // Pass currentIndex - 1 so warmYoutubeQueueAhead starts at currentIndex itself,
  // ensuring the playing track is cached in addition to the next 3.
  warmYoutubeQueueAhead(room.queue, room.currentIndex - 1, 4);
}

async function saveQueue(channelId, queue) {
  if (isEphemeralRoom(channelId)) return;
  try {
    const filePath = join(playlistsDir, `${channelId}.json`);
    await fs.writeFile(filePath, JSON.stringify(queue, null, 2));
  } catch (err) {
    console.error(`Failed to save queue for channel ${channelId}:`, err);
  }
}

function pruneDeletedHistory(history) {
  const cutoff = Date.now() - HISTORY_RETENTION_MS;
  return (Array.isArray(history) ? history : [])
    .filter((entry) => Number(entry?.deletedAt || 0) >= cutoff)
    .slice(-HISTORY_MAX_ENTRIES);
}

async function saveDeletedHistory(channelId, deletedHistory) {
  if (isEphemeralRoom(channelId)) return;
  try {
    const filePath = join(playlistsDir, `${channelId}.history.json`);
    const pruned = pruneDeletedHistory(deletedHistory);
    await fs.writeFile(filePath, JSON.stringify(pruned, null, 2));
  } catch (err) {
    console.error(`Failed to save deleted history for channel ${channelId}:`, err);
  }
}

async function loadDeletedHistory(channelId) {
  if (isEphemeralRoom(channelId)) return [];
  try {
    const filePath = join(playlistsDir, `${channelId}.history.json`);
    const data = await fs.readFile(filePath, 'utf8');
    return pruneDeletedHistory(JSON.parse(data));
  } catch {
    return [];
  }
}

function pushDeletedHistory(room, track, deletedBy) {
  if (!track?.id || !track?.title) return;
  const key = `${track.service || 'youtube'}:${track.id}`;
  const existing = (room.deletedHistory || []).find((h) => `${h?.service || 'youtube'}:${h?.id || ''}` === key);
  const entry = {
    id: track.id,
    title: track.title,
    artist: track.artist || '',
    thumbnail: track.thumbnail || '',
    service: track.service || 'youtube',
    addedBy: track.addedBy || '',
    deletedBy: deletedBy || '',
    deletedAt: Date.now(),
    timesDeleted: Number(existing?.timesDeleted || 0) + 1,
  };

  // Dictionary-style upsert: keep one entry per song key and refresh it as most recent.
  const deduped = (room.deletedHistory || []).filter((h) => `${h?.service || 'youtube'}:${h?.id || ''}` !== key);
  deduped.push(entry);
  room.deletedHistory = pruneDeletedHistory(deduped);
}

async function loadQueue(channelId) {
  if (isEphemeralRoom(channelId)) return [];
  try {
    const filePath = join(playlistsDir, `${channelId}.json`);
    const data = await fs.readFile(filePath, 'utf8');
    return JSON.parse(data);
  } catch (err) {
    // File doesn't exist or error reading, return empty queue
    return [];
  }
}

async function getRoom(channelId) {
  if (!rooms.has(channelId)) {
    const queue = await loadQueue(channelId);
    const deletedHistory = await loadDeletedHistory(channelId);
    rooms.set(channelId, {
      queue,
      currentIndex: queue.length > 0 ? 0 : -1,
      isPlaying: false,
      djUserId: null,
      currentService: 'youtube',
      position: 0,
      syncedAt: Date.now(),
      deletedHistory,
      // Ships with every room:state broadcast so the History tab can state the
      // real window instead of hardcoding a number that drifts when the
      // HISTORY_RETENTION_DAYS override is set.
      historyRetentionDays: HISTORY_RETENTION_DAYS,
    });
  }
  return rooms.get(channelId);
}

// ────────────────────────────────────────────────
// Who is listening
// ────────────────────────────────────────────────
// A name is whatever the listener calls themselves, so cap it and drop control
// characters before it lands in everyone else's list.
function cleanDisplayName(name) {
  return String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);
}

// Names a listener may set for themselves. LAN Party names are vouched for by the
// host page and Discord names come from Discord, so those rooms can't be renamed
// from here — it would let anyone in the channel pass as someone else.
function allowsSelfNaming(channelId) {
  return channelId.startsWith('lt:') || channelId.startsWith('solo:');
}

// One entry per listener, not per connection: a phone and a laptop signed in as the
// same person are one listener on two devices.
function roomMembers(channelId) {
  const byUser = new Map();
  for (const socketId of io.sockets.adapter.rooms.get(channelId) || []) {
    const s = io.sockets.sockets.get(socketId);
    if (!s) continue;
    const memberId = String(s.handshake.query.userId);
    const existing = byUser.get(memberId);
    if (existing) existing.devices++;
    else byUser.set(memberId, { userId: memberId, username: s.data.username || '', devices: 1 });
  }
  return [...byUser.values()];
}

function broadcastMembers(channelId) {
  io.to(channelId).emit('room:members', roomMembers(channelId));
}

// ────────────────────────────────────────────────
// Socket.io — real-time sync
// ────────────────────────────────────────────────
io.on('connection', async (socket) => {
  const { channelId, userId, username } = socket.handshake.query;

  if (!channelId || !userId || !isAcceptableRoomKey(channelId)) {
    socket.disconnect(true);
    return;
  }

  // Before the await below: a handler attached after it would miss a disconnect (or a
  // sign-in code) that arrived while the room was loading.
  attachSpotifySignIn(socket);

  // Held on the socket rather than read from the handshake, because a listener who
  // joins a party is asked for a name after they have already connected.
  socket.data.username = cleanDisplayName(username);
  const nameOf = () => socket.data.username;

  socket.join(channelId);
  const room = await getRoom(channelId);

  // First user becomes DJ; if the previous DJ reconnects, restore their role
  if (!room.djUserId || room.djUserId === userId) {
    room.djUserId = userId;
  }

  socket.emit('room:state', { ...room });
  socket.to(channelId).emit('user:joined', { userId, username: nameOf() });
  broadcastMembers(channelId);

  // A listener naming (or renaming) themselves. Applies to every device they have in
  // the room, so their phone and laptop don't show as two different people.
  socket.on('user:rename', (name) => {
    if (!allowsSelfNaming(channelId)) return;
    const clean = cleanDisplayName(name);
    if (!clean) return;
    for (const socketId of io.sockets.adapter.rooms.get(channelId) || []) {
      const s = io.sockets.sockets.get(socketId);
      if (s && String(s.handshake.query.userId) === String(userId)) s.data.username = clean;
    }
    broadcastMembers(channelId);
  });
  // Kick off URL resolution for the current track immediately on connect so
  // the audio cache is warm before the client requests it.
  warmUpcomingTracks(room);

  // Anyone can add a track
  socket.on('queue:add', (track) => {
    if (!track?.id || !track?.title || !track?.service) return;
    room.queue.push({
      id: track.id,
      title: track.title,
      artist: track.artist || '',
      thumbnail: track.thumbnail || '',
      service: track.service,
      addedBy: nameOf(),
    });
    const shouldStart =
      room.currentIndex === -1 ||
      !room.isPlaying;
    if (shouldStart) {
      room.currentIndex = room.queue.length - 1;
      room.isPlaying = true;
      room.position = 0;
      room.syncedAt = Date.now();
    }
    io.to(channelId).emit('room:state', { ...room });
    saveQueue(channelId, room.queue);
    warmUpcomingTracks(room);
  });

  // Only the DJ can skip
  socket.on('queue:skip', () => {
    if (userId !== room.djUserId) return;
    if (room.queue.length === 0) {
      room.currentIndex = -1;
      room.isPlaying = false;
      room.position = 0;
      room.syncedAt = Date.now();
      io.to(channelId).emit('room:state', { ...room });
      return;
    }
    if (room.currentIndex < room.queue.length - 1) {
      room.currentIndex++;
      room.position = 0;
      room.syncedAt = Date.now();
      room.isPlaying = true;
    } else {
      room.currentIndex = 0;
      room.position = 0;
      room.syncedAt = Date.now();
      room.isPlaying = true;
    }
    io.to(channelId).emit('room:state', { ...room });
    saveQueue(channelId, room.queue);
    warmUpcomingTracks(room);
  });

  // DJ pushes periodic position/state sync to followers
  socket.on('player:sync', ({ position, isPlaying }) => {
    if (userId !== room.djUserId) return;
    if (typeof position === 'number') room.position = position;
    if (typeof isPlaying === 'boolean') room.isPlaying = isPlaying;
    room.syncedAt = Date.now();
    socket.to(channelId).emit('room:state', { ...room });
  });

  // A returning solo listener restoring the queue their own browser remembered.
  // Restricted to solo rooms — a shared party's queue belongs to the party, not to
  // whoever reconnects first — and only into a room that is still empty, so it can
  // never overwrite live state (e.g. a second tab that already restored).
  socket.on('queue:restore', (payload) => {
    if (!channelId.startsWith('solo:')) return;
    if (room.queue.length > 0) return;

    const queue = sanitizeTrackList(payload?.queue);
    if (queue.length === 0) return;

    const index = Number(payload?.currentIndex);
    const position = Number(payload?.position);
    room.queue = queue;
    room.currentIndex = Number.isInteger(index) && index >= 0 && index < queue.length ? index : 0;
    room.currentService = payload?.currentService === 'spotify' ? 'spotify' : 'youtube';
    room.position = Number.isFinite(position) && position > 0 ? position : 0;
    // Never auto-start: returning to a tab shouldn't blast music, and browsers
    // would refuse the playback anyway without an interaction.
    room.isPlaying = false;
    room.syncedAt = Date.now();
    io.to(channelId).emit('room:state', { ...room });
    warmUpcomingTracks(room);
  });

  // Only the DJ can switch services
  socket.on('service:switch', (service) => {
    if (userId !== room.djUserId) return;
    if (service !== 'youtube' && service !== 'spotify') return;
    room.currentService = service;
    io.to(channelId).emit('room:state', { ...room });
  });

  // Anyone can remove a track
  socket.on('queue:remove', (index) => {
    if (typeof index !== 'number' || index < 0 || index >= room.queue.length) return;
    const [removedTrack] = room.queue.splice(index, 1);
    pushDeletedHistory(room, removedTrack, String(nameOf() || userId));
    if (room.queue.length === 0) {
      room.currentIndex = -1;
      room.isPlaying = false;
    } else if (index === room.currentIndex) {
      room.currentIndex = Math.min(room.currentIndex, room.queue.length - 1);
      room.position = 0;
      room.syncedAt = Date.now();
    } else if (index < room.currentIndex) {
      room.currentIndex = Math.max(0, room.currentIndex - 1);
    }
    io.to(channelId).emit('room:state', { ...room });
    saveQueue(channelId, room.queue);
    saveDeletedHistory(channelId, room.deletedHistory);
    warmUpcomingTracks(room);
  });

  // Only DJ can clear queue for everyone
  socket.on('queue:clear', () => {
    if (userId !== room.djUserId) return;
    for (const track of room.queue) {
      pushDeletedHistory(room, track, String(nameOf() || userId));
    }
    room.queue = [];
    room.currentIndex = -1;
    room.isPlaying = false;
    room.position = 0;
    room.syncedAt = Date.now();
    io.to(channelId).emit('room:state', { ...room });
    saveQueue(channelId, room.queue);
    saveDeletedHistory(channelId, room.deletedHistory);
  });

  // Only DJ can shuffle queue order (Fisher-Yates, keeps current track in place)
  socket.on('queue:shuffle', () => {
    if (userId !== room.djUserId) return;
    if (room.queue.length <= 1) return;
    const currentTrack = room.queue[room.currentIndex];
    // Fisher-Yates shuffle
    for (let i = room.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = room.queue[i];
      room.queue[i] = room.queue[j];
      room.queue[j] = tmp;
    }
    // Re-locate the currently playing track so playback continues uninterrupted
    if (currentTrack) {
      const newIndex = room.queue.indexOf(currentTrack);
      room.currentIndex = newIndex >= 0 ? newIndex : 0;
    }
    room.syncedAt = Date.now();
    io.to(channelId).emit('room:state', { ...room });
    saveQueue(channelId, room.queue);
    warmUpcomingTracks(room);
  });

  // Only DJ can clear deleted history for everyone
  socket.on('history:clear', () => {
    if (userId !== room.djUserId) return;
    room.deletedHistory = [];
    io.to(channelId).emit('room:state', { ...room });
    saveDeletedHistory(channelId, room.deletedHistory);
  });

  // DJ jumps to a specific track
  socket.on('queue:play-now', (index) => {
    if (userId !== room.djUserId) return;
    if (typeof index !== 'number' || index < 0 || index >= room.queue.length) return;
    room.currentIndex = index;
    room.position = 0;
    room.syncedAt = Date.now();
    room.isPlaying = true;
    io.to(channelId).emit('room:state', { ...room });
    saveQueue(channelId, room.queue);
    warmUpcomingTracks(room);
  });

  socket.on('queue:play-track', (track) => {
    if (userId !== room.djUserId) return;
    if (!track?.id || !track?.title || !track?.service) return;
    room.queue.push({
      id: track.id,
      title: track.title,
      artist: track.artist || '',
      thumbnail: track.thumbnail || '',
      service: track.service,
      addedBy: nameOf(),
    });
    room.currentIndex = room.queue.length - 1;
    room.position = 0;
    room.isPlaying = true;
    room.syncedAt = Date.now();
    io.to(channelId).emit('room:state', { ...room });
    saveQueue(channelId, room.queue);
    warmUpcomingTracks(room);
  });

  socket.on('queue:load-playlist', (tracks) => {
    if (userId !== room.djUserId) return;
    if (!Array.isArray(tracks)) return;
    const playlistTracks = tracks
      .filter((track) => track?.id && track?.title && track?.service)
      .map((track) => ({
        id: track.id,
        title: track.title,
        artist: track.artist || '',
        thumbnail: track.thumbnail || '',
        service: track.service,
        addedBy: nameOf(),
      }));
    room.queue = playlistTracks;
    room.currentIndex = playlistTracks.length > 0 ? 0 : -1;
    room.isPlaying = playlistTracks.length > 0;
    room.position = 0;
    room.syncedAt = Date.now();
    io.to(channelId).emit('room:state', { ...room });
    saveQueue(channelId, room.queue);
    warmUpcomingTracks(room);
  });

  // Any user can claim DJ:
  //   • If the DJ is offline → immediately transfer
  //   • If the DJ is online  → notify them and start a 10 s auto-transfer timer
  socket.on('dj:claim', () => {
    const activeSockets = io.sockets.adapter.rooms.get(channelId);

    const djSocket = activeSockets
      ? [...activeSockets]
          .map((sid) => io.sockets.sockets.get(sid))
          .find((s) => s && s.handshake.query.userId === room.djUserId && s.id !== socket.id)
      : undefined;

    if (!djSocket) {
      // DJ is offline — transfer immediately
      room.djUserId = userId;
      io.to(channelId).emit('dj:changed', { djUserId: room.djUserId });
      return;
    }

    // Cancel any previous pending claim from another user
    const existing = pendingClaims.get(channelId);
    if (existing) clearTimeout(existing.timer);

    const timer = setTimeout(() => {
      pendingClaims.delete(channelId);
      room.djUserId = userId;
      io.to(channelId).emit('dj:changed', { djUserId: room.djUserId });
    }, 10000);

    pendingClaims.set(channelId, {
      claimerId: userId,
      claimerUsername: nameOf(),
      timer,
      claimerSocketId: socket.id,
    });

    djSocket.emit('dj:claim-request', { claimerId: userId, claimerUsername: nameOf() });
  });

  // Current DJ responds to a pending claim request
  socket.on('dj:claim-respond', ({ approved }) => {
    if (userId !== room.djUserId) return;
    const pending = pendingClaims.get(channelId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingClaims.delete(channelId);

    if (approved) {
      room.djUserId = pending.claimerId;
      io.to(channelId).emit('dj:changed', { djUserId: room.djUserId });
    } else {
      const claimerSocket = io.sockets.sockets.get(pending.claimerSocketId);
      claimerSocket?.emit('dj:claim-denied');
    }
  });

  // Claimer cancels their pending request
  socket.on('dj:claim-cancel', () => {
    const pending = pendingClaims.get(channelId);
    if (!pending || pending.claimerId !== userId) return;
    clearTimeout(pending.timer);
    pendingClaims.delete(channelId);
    // Notify the DJ that the request was cancelled
    const activeSockets = io.sockets.adapter.rooms.get(channelId);
    const djSocket = activeSockets
      ? [...activeSockets]
          .map((sid) => io.sockets.sockets.get(sid))
          .find((s) => s && s.handshake.query.userId === room.djUserId)
      : undefined;
    djSocket?.emit('dj:claim-cancelled');
  });

  // The DJ hands the role to someone else in the room (Listeners tab: right-click
  // or long-press a listener). Only to someone connected right now, so the role
  // can't be parked on an id nobody holds.
  socket.on('dj:transfer', (payload) => {
    if (userId !== room.djUserId) return;
    const toUserId = String(payload?.toUserId ?? '');
    if (!toUserId || toUserId === userId) return;
    if (!roomMembers(channelId).some((m) => m.userId === toUserId)) return;

    // A claim still waiting on this DJ is moot now: the role has moved on.
    const pending = pendingClaims.get(channelId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingClaims.delete(channelId);
      if (pending.claimerId !== toUserId) {
        io.sockets.sockets.get(pending.claimerSocketId)?.emit('dj:claim-denied');
      }
    }

    room.djUserId = toUserId;
    io.to(channelId).emit('dj:changed', {
      djUserId: room.djUserId,
      handedOverBy: String(nameOf() || ''),
    });
  });

  // Drag-and-drop reorder
  socket.on('queue:reorder', ({ from, to }) => {
    if (typeof from !== 'number' || typeof to !== 'number') return;
    if (from < 0 || from >= room.queue.length || to < 0 || to >= room.queue.length) return;
    if (from === to) return;
    const [moved] = room.queue.splice(from, 1);
    room.queue.splice(to, 0, moved);
    if (room.currentIndex === from) {
      room.currentIndex = to;
    } else if (from < room.currentIndex && to >= room.currentIndex) {
      room.currentIndex -= 1;
    } else if (from > room.currentIndex && to <= room.currentIndex) {
      room.currentIndex += 1;
    }
    io.to(channelId).emit('room:state', { ...room });
    warmUpcomingTracks(room);
  });

  socket.on('disconnect', () => {
    socket.to(channelId).emit('user:left', { userId });

    if (room.djUserId === userId) {
      const sockets = io.sockets.adapter.rooms.get(channelId);
      if (sockets?.size > 0) {
        const nextSocketId = [...sockets][0];
        const nextSocket = io.sockets.sockets.get(nextSocketId);
        if (nextSocket) {
          room.djUserId = nextSocket.handshake.query.userId;
          io.to(channelId).emit('dj:changed', { djUserId: room.djUserId });
        }
      }
      // If room is empty, keep djUserId so the same person reclaims it on rejoin
    }

    // "Listen Together" rooms are discarded as soon as the last person leaves so a
    // stale code never resurrects old state. Solo (per-tab session) rooms are kept in
    // memory while empty so a page reload within the same browser session keeps its
    // queue — they are never written to disk and vanish on the next server restart,
    // matching "session-only" persistence. Discord rooms persist to disk as before.
    const remaining = io.sockets.adapter.rooms.get(channelId)?.size ?? 0;
    if (remaining === 0 && channelId.startsWith('lt:')) {
      rooms.delete(channelId);
      const pc = pendingClaims.get(channelId);
      if (pc) {
        clearTimeout(pc.timer);
        pendingClaims.delete(channelId);
      }
    }

    // The socket has already left the room here, so this list is everyone else.
    if (remaining > 0) broadcastMembers(channelId);
  });
});

// Create a shareable "Listen Together" room. Server-side generation guarantees the
// code is unique among live rooms. Reachable as POST /api/rooms via the /api rewrite.
function generateRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to avoid confusion
  let code;
  do {
    code = Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
  } while (rooms.has(`lt:${code}`));
  return code;
}

// Upper bound on a seeded queue — the payload is client-supplied, so cap it.
const MAX_SEED_TRACKS = 300;

// Tracks arriving from a browser (party seed, or a restored queue) are untrusted:
// keep only the fields the room model uses and bound the length.
function sanitizeTrackList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((track) => track?.id && track?.title && track?.service)
    .slice(0, MAX_SEED_TRACKS)
    .map((track) => ({
      id: String(track.id),
      title: String(track.title),
      artist: track.artist ? String(track.artist) : '',
      thumbnail: track.thumbnail ? String(track.thumbnail) : '',
      service: track.service === 'spotify' ? 'spotify' : 'youtube',
      addedBy: track.addedBy ? String(track.addedBy) : '',
    }));
}

// Copies a solo listener's current queue into the room they're creating, so starting
// a party doesn't throw away what they were already playing.
function applySeedState(room, seed) {
  if (!seed) return;

  const queue = sanitizeTrackList(seed.queue);
  if (queue.length === 0) return;

  const index = Number(seed.currentIndex);
  const position = Number(seed.position);

  room.queue = queue;
  room.currentIndex = Number.isInteger(index) && index >= 0 && index < queue.length ? index : 0;
  room.currentService = seed.currentService === 'spotify' ? 'spotify' : 'youtube';
  // Carry the playhead so the track picks up where the creator left off rather
  // than restarting. syncedAt is now, so joiners compute drift from this moment.
  room.position = Number.isFinite(position) && position > 0 ? position : 0;
  room.isPlaying = !!seed.isPlaying;
  room.syncedAt = Date.now();

  // Resolve the audio URLs up front — the creator is mid-navigation and will ask
  // for the current track a moment from now.
  warmUpcomingTracks(room);
}

app.post('/rooms', async (req, res) => {
  const code = generateRoomCode();
  const room = await getRoom(`lt:${code}`); // reserve immediately so a concurrent POST can't collide
  applySeedState(room, req.body?.seed);
  res.json({ code });
});

// Health check — used by uptime monitors and the Cloudflare Tunnel health probe
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), rooms: rooms.size });
});

// ── Android app download ────────────────────────────────────────────────────
// The APK is built from mobile/ (see mobile/README.md) and copied here with
// `npm run publish:apk`. The mobile web UI only shows its download banner when
// /download/android/meta reports the file is actually present, so a deploy
// without the APK degrades to no banner rather than a dead link.
const ANDROID_APK_FILENAME = 'JumpVaultMusic.apk';
const ANDROID_APK_DOWNLOAD_NAME = 'VaultMusic.apk';
const androidApkPath = join(__dirname, 'downloads', ANDROID_APK_FILENAME);
// Written next to the APK by publish:apk. The installed app compares its own
// versionCode with this to offer an in-app update; without it, no update is offered.
const androidVersionPath = join(__dirname, 'downloads', 'JumpVaultMusic.json');

async function publishedAndroidVersion() {
  try {
    const { versionCode, versionName } = JSON.parse(await fs.readFile(androidVersionPath, 'utf8'));
    return Number.isInteger(versionCode) && typeof versionName === 'string' ? { versionCode, versionName } : {};
  } catch {
    return {};
  }
}

app.get('/download/android/meta', async (_req, res) => {
  res.set('Cache-Control', 'no-cache');
  try {
    const stat = await fs.stat(androidApkPath);
    res.json({
      available: true,
      sizeBytes: stat.size,
      updatedAt: stat.mtimeMs,
      ...(await publishedAndroidVersion()),
    });
  } catch {
    res.json({ available: false });
  }
});

app.get('/download/android', async (_req, res) => {
  try {
    await fs.access(androidApkPath);
  } catch {
    return res.status(404).send('Android app is not available yet.');
  }
  // The APK MIME type plus an attachment disposition is what makes the browser
  // prompt to download instead of trying to render the bytes.
  res.set('Content-Type', 'application/vnd.android.package-archive');
  // The name people see when it downloads. The file on disk keeps its old name, which
  // publish:apk and the version file are built around.
  res.set('Content-Disposition', `attachment; filename="${ANDROID_APK_DOWNLOAD_NAME}"`);
  res.set('Cache-Control', 'no-cache');
  res.sendFile(androidApkPath);
});

// Serve React production build (client/dist) for Discord Activity
const clientDist = join(__dirname, '../client/dist');
// extensions: lets /terms and /privacy (client/public/*.html) resolve without ".html";
// those are the links given to Discord's Developer Portal.
app.use(express.static(clientDist, { extensions: ['html'] }));
// Express 5 path syntax: a bare '*' is rejected at startup. '/{*splat}' is the
// catch-all that also matches '/' itself ('/*splat' would require a segment).
app.get('/{*splat}', (_req, res) => {
  res.sendFile(join(clientDist, 'index.html'));
});

const PORT = process.env.PORT || 3001;
httpServer.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

// ────────────────────────────────────────────────
// Graceful shutdown — tell listeners before the lights go out
// ────────────────────────────────────────────────
// A deploy restarts this process, and every ephemeral room (solo sessions and
// Listen Together parties) lives only in this process's memory. Going down
// silently is what made an update look like "the app cleared my queue": the
// client reconnected into a brand new empty room with no idea why.
//
// So announce it first. The client saves what it has, shows a notice, and
// restores its queue on the way back up. The delay before exit exists purely so
// the emit reaches the wire — pm2 sends SIGINT and waits ~1.6s before SIGKILL,
// so keep this comfortably inside that window.
const SHUTDOWN_NOTICE_MS = 500;
let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received — notifying ${io.engine.clientsCount} client(s) before restart`);

  // Listeners in a party lose the shared room entirely; a solo listener keeps a
  // local copy. The client decides what to say — it knows which one it is.
  io.emit('server:updating', { reason: 'update', reconnectHintMs: 4000 });

  setTimeout(() => {
    io.close();
    httpServer.close(() => process.exit(0));
    // Don't let a lingering keep-alive hold the process past the kill timeout.
    setTimeout(() => process.exit(0), 1500).unref();
  }, SHUTDOWN_NOTICE_MS);
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => shutdown(signal));
}
