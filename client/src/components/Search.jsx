import { useEffect, useMemo, useRef, useState } from 'react';
import { loadPlaylists, savePlaylists, subscribePlaylists } from '../playlistStore';
import ListenersPanel from './ListenersPanel.jsx';
import {
  chooseSeeds,
  clearTasteProfile,
  hasTasteHistory,
  loadTasteProfile,
  onTasteProfileChange,
  rankRecommendations,
  recordPick,
  recordSearch,
  tasteProfileVersion,
} from '../tasteProfile.js';

// A shown recommendation list is refreshed after this long even if nothing changed.
const RECS_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function thumbSrc(url) {
  if (!url) return '';
  if (url.startsWith('/media/thumb')) return url;
  if (url.startsWith('http://') || url.startsWith('https://')) {
    return `/media/thumb?src=${encodeURIComponent(url)}`;
  }
  return url;
}

// True for a YouTube or YouTube Music link that names a playlist (list=… or a
// /browse/VL… page). Mirrors extractYouTubePlaylistId on the server, which is
// what actually validates it — this only decides whether to offer an import.
function isPlaylistLink(text) {
  const raw = String(text || '').trim();
  if (!/youtu\.?be/i.test(raw)) return false;
  try {
    const url = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    const host = url.hostname.replace(/^(www|m)\./, '');
    if (host !== 'youtu.be' && !host.endsWith('youtube.com')) return false;
    return !!url.searchParams.get('list') || /^\/browse\/VL/.test(url.pathname);
  } catch {
    return false;
  }
}

function hasVideoId(text) {
  try {
    const raw = String(text || '').trim();
    return !!new URL(raw.startsWith('http') ? raw : `https://${raw}`).searchParams.get('v');
  } catch {
    return false;
  }
}

// "Playlist #1" again becomes "Playlist #1 (2)", so a re-import never hides the first.
function uniquePlaylistName(name, existing) {
  const base = String(name || '').trim() || 'Imported playlist';
  const taken = new Set(existing.map((p) => p.name));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}

export default function Search({ service, spotifyToken, spotifyRestoring, queue, deletedHistory, historyRetentionDays = 30, members = [], djUserId, selfUserId, roomKind, canRename, listenerName, onRename, onMakeDj, onAdd, onPlayTrack, onLoadPlaylist, onSpotifyLogin, onSpotifyConfirm, onSpotifyLogout, isDJ, canManageHistory, onClearHistory }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  // Second step of the Spotify sign-in: the page Spotify returns to shows a 6-digit
  // code, and it is typed here. Asked for in the page itself rather than a dialog —
  // window.prompt() does nothing in LAN Party's sandboxed frame.
  const [spotifyCodeStep, setSpotifyCodeStep] = useState(false);
  const [spotifyCode, setSpotifyCode] = useState('');
  const [spotifyCodeError, setSpotifyCodeError] = useState('');
  const [spotifyCodeBusy, setSpotifyCodeBusy] = useState(false);
  // The sign-in link as it was when the listener went for it. The link names this
  // connection, so a different one now means Vault Music reconnected and the server has
  // dropped the sign-in that code belonged to.
  const [spotifyCodeLink, setSpotifyCodeLink] = useState('');
  const spotifySignInDropped = spotifyCodeStep && !!spotifyCodeLink && onSpotifyLogin !== spotifyCodeLink;
  const [activeTab, setActiveTab] = useState('songs');
  const [isMobileLayout, setIsMobileLayout] = useState(() => window.innerWidth <= 600);
  const [showMobileSearch, setShowMobileSearch] = useState(false);
  const [playlists, setPlaylists] = useState(loadPlaylists);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState(null);
  const [playlistDropdown, setPlaylistDropdown] = useState(null); // { trackId, x, y }
  const [contextMenu, setContextMenu] = useState(null);
  const [showNewPlaylistInput, setShowNewPlaylistInput] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [pendingNewPlaylistTrack, setPendingNewPlaylistTrack] = useState(null);
  // Importing a YouTube / YouTube Music playlist by its link.
  const [showImportInput, setShowImportInput] = useState(false);
  const [importUrl, setImportUrl] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  // { playlistId, text } — the summary shown on the playlist that was just imported.
  const [importNotice, setImportNotice] = useState(null);
  // A playlist link pasted into Search: offered as an import instead of being
  // keyword-searched, which only ever turned up unrelated videos.
  const [playlistLinkOffer, setPlaylistLinkOffer] = useState('');
  const importInputRef = useRef(null);
  // Two-step "Clear History", like the queue's Clear: the first click arms the button,
  // a second click within a few seconds confirms. window.confirm() is not an option —
  // inside LAN Party's sandboxed frame (no allow-modals) it returns false without
  // showing anything, so the button silently did nothing there.
  const [clearHistoryArmed, setClearHistoryArmed] = useState(false);
  const clearHistoryTimerRef = useRef(null);
  const queuedIds = useMemo(() => new Set((queue || []).map((track) => track.id)), [queue]);

  // Recommendations for the empty search box. Built on this device from what the
  // listener searches for and adds (tasteProfile.js); the server only sees seed ids.
  const [recs, setRecs] = useState({ status: 'idle', items: [], version: null, at: 0 });
  const [tasteVersion, setTasteVersion] = useState(() => tasteProfileVersion());
  const [clearRecsArmed, setClearRecsArmed] = useState(false);
  const recsRequestRef = useRef(0);
  const recsWasVisibleRef = useRef(false);
  const clearRecsTimerRef = useRef(null);
  useEffect(() => onTasteProfileChange(() => setTasteVersion(tasteProfileVersion())), []);
  useEffect(() => () => clearTimeout(clearRecsTimerRef.current), []);
  // The server already prunes to its retention window; this second filter only
  // hides anything that slipped through. It has to use the SAME window the server
  // does — hardcoding 7 here would quietly cap the list at a week no matter what
  // the server kept.
  const historyItems = useMemo(() => {
    const cutoff = Date.now() - (historyRetentionDays * 24 * 60 * 60 * 1000);
    return (deletedHistory || [])
      .filter((entry) => Number(entry?.deletedAt || 0) >= cutoff)
      .sort((a, b) => Number(b.deletedAt || 0) - Number(a.deletedAt || 0));
  }, [deletedHistory, historyRetentionDays]);
  const activePlaylist = playlists.find((playlist) => playlist.id === selectedPlaylistId);
  const playlistCreateHint = pendingNewPlaylistTrack
    ? 'Create a playlist for the selected track.'
    : 'Create a playlist from your current queue.';
  const longPressTimerRef = useRef(null);
  const suppressPlaylistCardClickRef = useRef(false);
  const playlistInputRef = useRef(null);
  const contextMenuRef = useRef(null);
  const playlistDropdownRef = useRef(null);

  function persistPlaylists(updater) {
    setPlaylists((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      savePlaylists(next);
      return next;
    });
  }

  useEffect(() => {
    function handleClickOutside(event) {
      const target = event.target;
      const insideContext = contextMenuRef.current?.contains(target);
      const insidePlaylist = playlistDropdownRef.current?.contains(target);
      if (insideContext || insidePlaylist) return;
      if (playlistDropdown || contextMenu) {
        setPlaylistDropdown(null);
        setContextMenu(null);
      }
    }
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, [playlistDropdown, contextMenu]);

  useEffect(() => subscribePlaylists(setPlaylists), []);

  useEffect(() => () => clearTimeout(clearHistoryTimerRef.current), []);

  useEffect(() => {
    const onResize = () => setIsMobileLayout(window.innerWidth <= 600);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (showNewPlaylistInput && playlistInputRef.current) {
      playlistInputRef.current.focus();
    }
  }, [showNewPlaylistInput]);

  useEffect(() => {
    if (showImportInput && importInputRef.current) importInputRef.current.focus();
  }, [showImportInput]);

  useEffect(() => {
    function handleCreateRequest(event) {
      openNewPlaylistInput(event.detail?.track || null);
    }

    window.addEventListener('playlist:create-request', handleCreateRequest);
    return () => window.removeEventListener('playlist:create-request', handleCreateRequest);
  }, []);

  function clampMenuPosition(state, ref, setState) {
    if (!state || !ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const margin = 8;
    let x = state.x;
    let y = state.y;
    const maxX = window.innerWidth - rect.width - margin;
    const maxY = window.innerHeight - rect.height - margin;
    if (x > maxX) x = Math.max(margin, maxX);
    if (y > maxY) y = Math.max(margin, maxY);
    if (x < margin) x = margin;
    if (y < margin) y = margin;
    if (x !== state.x || y !== state.y) {
      setState((prev) => (prev ? { ...prev, x, y } : prev));
    }
  }

  useEffect(() => {
    clampMenuPosition(contextMenu, contextMenuRef, setContextMenu);
  }, [contextMenu]);

  useEffect(() => {
    clampMenuPosition(playlistDropdown, playlistDropdownRef, setPlaylistDropdown);
  }, [playlistDropdown]);


  // Called from every way of taking the sign-in link (click, middle-click, the
  // right-click menu, Copy, selecting it), since any of them can end with a code.
  function beginSpotifyCodeStep() {
    // A code typed for a sign-in the server has since dropped is of no use.
    if (spotifySignInDropped) setSpotifyCode('');
    setSpotifyCodeStep(true);
    setSpotifyCodeLink(onSpotifyLogin);
    setSpotifyCodeError('');
  }

  function resetSpotifyCodeStep() {
    setSpotifyCodeStep(false);
    setSpotifyCode('');
    setSpotifyCodeError('');
  }

  async function submitSpotifyCode(e) {
    e.preventDefault();
    if (spotifyCodeBusy) return;
    if (spotifyCode.length !== 6) {
      setSpotifyCodeError('Enter all 6 digits of the code.');
      return;
    }
    setSpotifyCodeBusy(true);
    setSpotifyCodeError('');
    const result = (await onSpotifyConfirm?.(spotifyCode)) || { ok: false };
    setSpotifyCodeBusy(false);
    if (result.ok) {
      // The tokens follow over the socket and replace this whole prompt.
      resetSpotifyCodeStep();
      return;
    }
    setSpotifyCodeError(result.message || 'Could not confirm the code. Try again.');
    // These end the sign-in on the server; only a new one, from the link, can work.
    if (result.reason === 'none' || result.reason === 'expired' || result.reason === 'too-many-attempts') {
      setSpotifyCodeStep(false);
      setSpotifyCode('');
    }
  }

  async function handleCopyLoginUrl() {
    if (!onSpotifyLogin) return;
    beginSpotifyCodeStep();

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(onSpotifyLogin);
        setCopyStatus('Copied');
        return;
      }
    } catch {
      // Fall back to legacy copy path below when clipboard permissions are blocked.
    }

    try {
      const textarea = document.createElement('textarea');
      textarea.value = onSpotifyLogin;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopyStatus(ok ? 'Copied' : 'Copy blocked; select the link and press Ctrl+C');
    } catch {
      setCopyStatus('Copy blocked; select the link and press Ctrl+C');
    }
  }

  // Shown in place of results while the search box is empty — and only then.
  const recsVisible =
    service === 'youtube' &&
    activeTab === 'songs' &&
    !query.trim() &&
    results.length === 0 &&
    !loading &&
    !error &&
    !playlistLinkOffer &&
    (!isMobileLayout || showMobileSearch);

  // Must stay above the Spotify early return below: hooks may not change in
  // number between renders.
  // Load when the list comes into view and is missing, failed, old, or built from
  // an older profile. Not on every pick: that would reshuffle the list under the
  // listener's finger while they add from it.
  useEffect(() => {
    const becameVisible = recsVisible && !recsWasVisibleRef.current;
    recsWasVisibleRef.current = recsVisible;
    if (!becameVisible) return;
    const stale =
      recs.status === 'idle' ||
      recs.status === 'error' ||
      recs.version !== tasteVersion ||
      Date.now() - recs.at > RECS_MAX_AGE_MS;
    if (stale) loadRecommendations();
  }, [recsVisible]); // eslint-disable-line react-hooks/exhaustive-deps

  // Show Spotify connect prompt when service is Spotify but not authenticated
  if (service === 'spotify' && !spotifyToken) {
    if (spotifyRestoring) {
      return (
        <div className="search-panel spotify-connect-prompt">
          <div className="spotify-connect-icon" style={{ fontSize: 32 }}>⌛</div>
          <p className="spotify-connect-heading">Reconnecting to Spotify…</p>
          <p className="spotify-connect-sub">Restoring your previous session.</p>
        </div>
      );
    }
    return (
      <div className="search-panel spotify-connect-prompt">
        <div className="spotify-connect-icon">🎵</div>
        <p className="spotify-connect-heading">Connect your Spotify account</p>
        <p className="spotify-connect-sub">
          Sign in to search and play music from your Spotify library.
          <br />
          <strong>Spotify Premium is required for playback.</strong>
        </p>
        {typeof onSpotifyLogin === 'string' && onSpotifyLogin ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px', marginTop: '10px' }}>
            <a
              href={onSpotifyLogin}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-spotify"
              style={{ display: 'inline-block', textAlign: 'center', textDecoration: 'none' }}
              onClick={beginSpotifyCodeStep}
              onAuxClick={beginSpotifyCodeStep}
              onContextMenu={beginSpotifyCodeStep}
            >
              Click Here to Sign In
            </a>
            <p style={{ margin: '5px 0 0', fontSize: '11px', color: 'var(--text-sub)', textAlign: 'center' }}>
              Or copy this link and paste it into your device's web browser:
            </p>
            <div style={{ display: 'flex', gap: '6px', width: '100%', maxWidth: '400px' }}>
              <input
                readOnly
                value={onSpotifyLogin}
                style={{ 
                  flex: 1, minWidth: 0, padding: '4px 6px', fontSize: '10px', borderRadius: '4px',
                  border: '1px solid var(--border)', background: 'rgba(0, 0, 0, 0.5)', 
                  color: 'white', outline: 'none' 
                }}
                onClick={(e) => {
                  e.target.select();
                  beginSpotifyCodeStep();
                }}
              />
              <button
                style={{ 
                  padding: '4px 12px', fontSize: '11px', cursor: 'pointer', 
                  borderRadius: '4px', background: 'white', color: 'black', 
                  border: 'none', fontWeight: 'bold' 
                }}
                onClick={handleCopyLoginUrl}
              >
                Copy
              </button>
            </div>
            {copyStatus ? (
              <p style={{ margin: '4px 0 0', fontSize: '11px', color: 'var(--text-sub)' }}>{copyStatus}</p>
            ) : null}
            {spotifyCodeStep && !spotifySignInDropped ? (
              <form className="spotify-code-step" onSubmit={submitSpotifyCode}>
                <label className="spotify-code-label" htmlFor="spotify-code-input">
                  Enter the 6-digit code shown on the Spotify page
                </label>
                <div className="spotify-code-row">
                  <input
                    id="spotify-code-input"
                    className="spotify-code-input"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={6}
                    autoComplete="off"
                    value={spotifyCode}
                    onChange={(e) => {
                      setSpotifyCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                      setSpotifyCodeError('');
                    }}
                  />
                  <button type="submit" className="btn-spotify" disabled={spotifyCodeBusy}>
                    {spotifyCodeBusy ? 'Checking…' : 'Confirm'}
                  </button>
                </div>
                <button type="button" className="spotify-code-restart" onClick={resetSpotifyCodeStep}>
                  Start over
                </button>
              </form>
            ) : null}
            {spotifySignInDropped ? (
              <p className="spotify-code-error" role="alert">
                Vault Music reconnected, so the sign-in you started was dropped. Use the link above to start again.
              </p>
            ) : spotifyCodeError ? (
              <p className="spotify-code-error" role="alert">{spotifyCodeError}</p>
            ) : null}
          </div>
        ) : (
          <button className="btn-spotify" disabled>
            Loading...
          </button>
        )}
        <p className="spotify-note">Spotify Premium required for in-app playback.</p>
      </div>
    );
  }

  function openNewPlaylistInput(track = null) {
    setActiveTab('playlist');
    // The queue's "+ New Playlist" fires this while the phone panel is still
    // collapsed, so without this the form mounts nowhere and the tap does
    // nothing — then strands its state on the next visit. Inert on desktop:
    // both readers of the flag are gated on isMobileLayout.
    setShowMobileSearch(true);
    setPendingNewPlaylistTrack(track);
    setShowNewPlaylistInput(true);
    setShowImportInput(false);
    setNewPlaylistName('');
    setPlaylistDropdown(null);
    setContextMenu(null);
    setSelectedPlaylistId(null);
  }

  function submitNewPlaylist() {
    const name = newPlaylistName.trim();
    if (!name) return;
    const id = `pl-${Date.now()}`;
    const newPlaylist = {
      id,
      name,
      tracks: pendingNewPlaylistTrack
        ? [{ ...pendingNewPlaylistTrack }]
        : queue.map((track) => ({ ...track })),
    };
    persistPlaylists((prev) => [...prev, newPlaylist]);
    setSelectedPlaylistId(id);
    setActiveTab('playlist');
    setShowNewPlaylistInput(false);
    setNewPlaylistName('');
    setPendingNewPlaylistTrack(null);
  }

  function cancelNewPlaylist() {
    setShowNewPlaylistInput(false);
    setNewPlaylistName('');
    setPendingNewPlaylistTrack(null);
  }

  function openImportInput(prefill = '') {
    setActiveTab('playlist');
    setShowMobileSearch(true);
    setShowNewPlaylistInput(false);
    setSelectedPlaylistId(null);
    setImportUrl(prefill);
    setImportError('');
    setShowImportInput(true);
  }

  function cancelImport() {
    setShowImportInput(false);
    setImportUrl('');
    setImportError('');
  }

  // Reads the playlist through the server and saves it as one of this browser's
  // playlists, then opens it. Works from the Playlist tab and from a link pasted
  // into Search; both land on the new playlist.
  async function importPlaylist(link) {
    const target = String(link || '').trim();
    if (!target || importing) return;
    setImporting(true);
    setImportError('');
    try {
      const res = await fetch(`/api/youtube/playlist?url=${encodeURIComponent(target)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Import failed. Please try again.');
      if (!data.tracks?.length) throw new Error('That playlist has no songs that can be played.');

      const id = `pl-${Date.now()}`;
      persistPlaylists((prev) => [
        ...prev,
        { id, name: uniquePlaylistName(data.title, prev), tracks: data.tracks },
      ]);

      const parts = [`Imported ${data.tracks.length} ${data.tracks.length === 1 ? 'song' : 'songs'} from YouTube.`];
      if (data.skipped > 0) {
        parts.push(`${data.skipped} unavailable (deleted or private) ${data.skipped === 1 ? 'was' : 'were'} left out.`);
      }
      if (data.truncated) {
        parts.push(`The playlist has ${data.total}; only the first ${data.limit} were imported.`);
      }
      setImportNotice({ playlistId: id, text: parts.join(' ') });

      setShowImportInput(false);
      setImportUrl('');
      setPlaylistLinkOffer('');
      setActiveTab('playlist');
      setShowMobileSearch(true);
      setSelectedPlaylistId(id);
    } catch (err) {
      setImportError(err.message);
    } finally {
      setImporting(false);
    }
  }

  function selectPlaylist(id) {
    setSelectedPlaylistId(id);
  }

  function clearSelectedPlaylist() {
    setSelectedPlaylistId(null);
  }

  function handlePlaylistCardContextMenu(e, playlist) {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      type: 'playlist',
      playlist,
    });
  }

  function handlePlaylistCardTap(playlistId) {
    if (suppressPlaylistCardClickRef.current) {
      suppressPlaylistCardClickRef.current = false;
      return;
    }
    selectPlaylist(playlistId);
  }

  function handlePlaylistCardTouchStart(e, playlist) {
    const timer = setTimeout(() => {
      const touch = e.touches?.[0];
      suppressPlaylistCardClickRef.current = true;
      setContextMenu({
        x: touch?.clientX || 0,
        y: (touch?.clientY || 0) + 20,
        type: 'playlist',
        playlist,
      });
    }, 500);
    longPressTimerRef.current = timer;
  }

  function clearPlaylistCardLongPress() {
    clearTimeout(longPressTimerRef.current);
  }

  function handlePlaylistSongContextMenu(e, songIndex) {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      type: 'song',
      songIndex,
    });
  }

  function openPlaylistDropdown(e, track) {
    e.stopPropagation();
    const rect = e.target.getBoundingClientRect();
    setPlaylistDropdown({
      track,
      x: rect.left,
      y: rect.bottom + 4,
      // Only search results and recommendations open it this way; adding one of
      // those to a playlist counts as a pick for recommendations.
      fromSearch: true,
    });
  }

  function closeContextMenu() {
    setContextMenu(null);
    setPlaylistDropdown(null);
  }

  function playSelectedPlaylist() {
    const playlistToPlay = contextMenu?.type === 'playlist' ? contextMenu.playlist : activePlaylist;
    if (!playlistToPlay) return;
    onLoadPlaylist(playlistToPlay.tracks);
    closeContextMenu();
  }

  // Append every track in a playlist to the current queue (without replacing it,
  // unlike "Play Now"). Works from the playlist card right-click menu or from the
  // button shown while a playlist is open.
  function addAllToQueue(playlist) {
    const target = playlist || (contextMenu?.type === 'playlist' ? contextMenu.playlist : activePlaylist);
    if (!target?.tracks?.length) return;
    target.tracks.forEach((track) => onAdd(track));
    closeContextMenu();
  }

  function deleteSelectedPlaylist() {
    if (contextMenu?.type !== 'playlist' || !contextMenu.playlist) return;
    const playlistId = contextMenu.playlist.id;
    persistPlaylists((prev) => prev.filter((playlist) => playlist.id !== playlistId));
    setSelectedPlaylistId((prev) => (prev === playlistId ? null : prev));
    closeContextMenu();
  }

  function addSelectedPlaylistTrackToQueue(track) {
    onAdd(track);
    closeContextMenu();
  }

  function playSelectedPlaylistTrack(track) {
    onPlayTrack(track);
    closeContextMenu();
  }

  function deleteSongFromPlaylist(songIndex) {
    if (!activePlaylist) return;
    const updatedTracks = activePlaylist.tracks.filter((_, index) => index !== songIndex);
    persistPlaylists((prev) =>
      prev.map((playlist) =>
        playlist.id === selectedPlaylistId
          ? { ...playlist, tracks: updatedTracks }
          : playlist
      )
    );
    closeContextMenu();
  }

  function addSongToPlaylist(track, playlistId) {
    persistPlaylists((prev) =>
      prev.map((playlist) =>
        playlist.id === playlistId
          ? { ...playlist, tracks: [...playlist.tracks, track] }
          : playlist
      )
    );
  }

  function createPlaylistFromSong(track) {
    openNewPlaylistInput(track);
  }

  async function handleSearch(e) {
    e.preventDefault();
    if (!query.trim()) return;

    setLoading(true);
    setResults([]);
    setError('');
    // A search always shows results, which live on the Songs tab — jump there so the
    // user isn't left staring at the Playlist/History tab wondering where results went.
    setActiveTab('songs');
    setSelectedPlaylistId(null);
    closeContextMenu();
    setImportError('');

    // A playlist link: offer to import it. A plain /playlist?list=… link has no
    // single song in it, so searching its text only ever found unrelated videos —
    // skip the search. A watch?v=…&list=… link (copied while a playlist was
    // playing) still shows that one song, with the import offered alongside.
    const playlistLink = isPlaylistLink(query);
    setPlaylistLinkOffer(playlistLink ? query.trim() : '');
    if (playlistLink && !hasVideoId(query)) {
      setLoading(false);
      return;
    }
    if (!playlistLink) recordSearch(query);

    try {
      const url =
        service === 'youtube'
          ? `/api/youtube/search?q=${encodeURIComponent(query)}`
          : `/api/spotify/search?q=${encodeURIComponent(query)}&access_token=${encodeURIComponent(spotifyToken)}`;

      const res = await fetch(url);
      if (!res.ok) throw new Error('Search failed');
      setResults(await res.json());
    } catch (err) {
      setError('Search failed. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  function handleAdd(track) {
    onAdd(track);
  }

  function clearSearch() {
    setQuery('');
    setResults([]);
    setError('');
    setPlaylistLinkOffer('');
    setImportError('');
  }

  function formatDeletedTime(ts) {
    const ageSec = Math.max(0, Math.floor((Date.now() - Number(ts || 0)) / 1000));
    if (ageSec < 60) return 'just now';
    if (ageSec < 3600) return `${Math.floor(ageSec / 60)}m ago`;
    if (ageSec < 86400) return `${Math.floor(ageSec / 3600)}h ago`;
    return `${Math.floor(ageSec / 86400)}d ago`;
  }

  function closeMobileSearch() {
    setShowMobileSearch(false);
    setPlaylistDropdown(null);
    setContextMenu(null);
  }

  function handleClearHistory() {
    clearTimeout(clearHistoryTimerRef.current);
    if (!clearHistoryArmed) {
      setClearHistoryArmed(true);
      clearHistoryTimerRef.current = setTimeout(() => setClearHistoryArmed(false), 3000);
      return;
    }
    clearHistoryTimerRef.current = null;
    setClearHistoryArmed(false);
    onClearHistory?.();
    closeContextMenu();
  }

  async function loadRecommendations() {
    const profile = loadTasteProfile();
    const version = tasteProfileVersion(profile);
    const request = ++recsRequestRef.current;
    if (!hasTasteHistory(profile)) {
      setRecs({ status: 'empty', items: [], version, at: Date.now() });
      return;
    }
    const seeds = chooseSeeds(profile);
    setRecs((prev) => ({ ...prev, status: 'loading', version }));
    try {
      const res = await fetch(`/api/youtube/recommend?seeds=${seeds.map((s) => s.id).join(',')}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { mixes } = await res.json();
      if (request !== recsRequestRef.current) return;
      setRecs({ status: 'ready', items: rankRecommendations(mixes, seeds, profile), version, at: Date.now() });
    } catch {
      if (request !== recsRequestRef.current) return;
      setRecs((prev) => ({ ...prev, status: 'error', version, at: Date.now() }));
    }
  }


  function handleClearRecs() {
    clearTimeout(clearRecsTimerRef.current);
    if (!clearRecsArmed) {
      setClearRecsArmed(true);
      clearRecsTimerRef.current = setTimeout(() => setClearRecsArmed(false), 3000);
      return;
    }
    setClearRecsArmed(false);
    recsRequestRef.current++;
    clearTasteProfile();
    setRecs({ status: 'empty', items: [], version: tasteProfileVersion(), at: Date.now() });
  }

  // One row of search results or recommendations.
  function renderTrackRow(track, { reason } = {}) {
    const isQueued = queuedIds.has(track.id);
    return (
      <div key={track.id} className={`search-result-item${reason ? ' search-result-item--rec' : ''}`}
        onTouchStart={(e) => {
          const timer = setTimeout(() => {
            const touch = e.touches?.[0];
            setPlaylistDropdown({ track, x: touch?.clientX || 0, y: (touch?.clientY || 0) + 20, fromSearch: true });
          }, 500);
          longPressTimerRef.current = timer;
        }}
        onTouchEnd={() => clearTimeout(longPressTimerRef.current)}
        onTouchMove={() => clearTimeout(longPressTimerRef.current)}
      >
        {track.thumbnail && <img src={thumbSrc(track.thumbnail)} alt="" loading="lazy" />}
        <div className="search-result-info">
          <div className="title">{track.title}</div>
          <div className="artist">{track.artist}</div>
        </div>
        {reason && <div className="rec-reason">{reason}</div>}
        <div className="search-result-actions">
          <button
            className={`btn-add${isQueued ? ' added' : ''}`}
            onClick={() => {
              handleAdd(track);
              recordPick(track);
            }}
            disabled={isQueued}
          >
            {isQueued ? '✓ Added' : '+ Queue'}
          </button>
          <div className="playlist-dropdown">
            <button
              className="btn-add-playlist"
              onClick={(e) => {
                if (playlists.length === 0) {
                  createPlaylistFromSong(track);
                } else {
                  openPlaylistDropdown(e, track);
                }
              }}
            >
              + Playlist
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`search-panel${isMobileLayout && showMobileSearch ? ' mobile-search-open' : ''}`}>
      {isMobileLayout && !showMobileSearch ? (
        // Playlists used to be two taps deep and behind a button labelled for
        // search, so it sits alongside as its own entry point on phones.
        <div className="mobile-launch-row">
          <button
            type="button"
            className="mobile-search-launch"
            onClick={() => {
              setActiveTab('songs');
              setShowMobileSearch(true);
            }}
          >
            Search Songs
          </button>
          <button
            type="button"
            className="mobile-search-launch"
            onClick={() => {
              setActiveTab('playlist');
              setSelectedPlaylistId(null);
              setShowMobileSearch(true);
            }}
          >
            Playlists
          </button>
        </div>
      ) : (
        <>
      <form onSubmit={handleSearch} className="search-input-wrapper">
        {/* Tabs come first so they hold the same spot on every tab. They used to
            sit under the search row, which meant switching away from Search
            removed the field and jumped the whole strip upwards. */}
        <div className="search-action-bar" role="tablist" aria-label="Panels">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'songs'}
            className={`btn-tab${activeTab === 'songs' ? ' active' : ''}`}
            onClick={() => {
              setActiveTab('songs');
              setSelectedPlaylistId(null);
              closeContextMenu();
            }}
          >
            Search
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'playlist'}
            className={`btn-tab${activeTab === 'playlist' ? ' active' : ''}`}
            onClick={() => {
              setActiveTab('playlist');
              setSelectedPlaylistId(null);
              closeContextMenu();
            }}
          >
            Playlist
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'history'}
            className={`btn-tab${activeTab === 'history' ? ' active' : ''}`}
            onClick={() => {
              setActiveTab('history');
              setSelectedPlaylistId(null);
              closeContextMenu();
            }}
          >
            History
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'listeners'}
            className={`btn-tab${activeTab === 'listeners' ? ' active' : ''}`}
            onClick={() => {
              setActiveTab('listeners');
              setSelectedPlaylistId(null);
              closeContextMenu();
            }}
            aria-label={`Listeners, ${members.length} here`}
          >
            Listeners
            {members.length > 0 && <span className="btn-tab-count">{members.length}</span>}
          </button>
        </div>

        {/* The row survives on every tab even though the field does not, because
            on a phone it carries the Back button — dropping the whole row would
            strand someone on Playlist or History with no way out. */}
        {(isMobileLayout || activeTab === 'songs') && (
        <div className="search-input-row">
          {isMobileLayout && (
            <button
              type="button"
              className="btn-mobile-search-back"
              onClick={closeMobileSearch}
              aria-label="Back"
            >
              ‹ Back
            </button>
          )}
          {activeTab === 'songs' && (
          <div className="search-input-field">
            <input
              className="search-input"
              placeholder={service === 'youtube' ? 'Search YouTube or paste a link…' : 'Search Spotify…'}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button type="button" className="btn-clear-search" onClick={clearSearch} aria-label="Clear search">
                ×
              </button>
            )}
          </div>
          )}
          {activeTab === 'songs' && (
            <button type="submit" className="btn-search" disabled={loading}>
              {loading ? '…' : 'Search'}
            </button>
          )}
        </div>
        )}
      </form>

      {error && (
        <p style={{ fontSize: 12, color: 'var(--danger)', marginBottom: 6 }}>{error}</p>
      )}

      {activeTab === 'playlist' ? (
        <div className="playlist-manager">
          <div className="playlist-manager-header">
            <div>
              <div className="playlist-manager-title">Playlists</div>
              <div className="playlist-manager-description">Create playlists, view songs, and add search results or queued tracks.</div>
            </div>
            <div className="playlist-creation-row">
              <button type="button" className="btn-new-playlist" onClick={() => openNewPlaylistInput(null)}>
                + New Playlist
              </button>
              <button
                type="button"
                className="btn-import-playlist"
                onClick={() => (showImportInput ? cancelImport() : openImportInput())}
                aria-expanded={showImportInput}
              >
                Import
              </button>
              {showImportInput && (
                <div className="new-playlist-entry">
                  <input
                    ref={importInputRef}
                    className="new-playlist-input"
                    type="url"
                    inputMode="url"
                    value={importUrl}
                    onChange={(e) => {
                      setImportUrl(e.target.value);
                      setImportError('');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        importPlaylist(importUrl);
                      }
                      if (e.key === 'Escape') cancelImport();
                    }}
                    placeholder="Paste a YouTube or YouTube Music playlist link"
                    disabled={importing}
                  />
                  <button
                    type="button"
                    className="btn-new-playlist-create"
                    onClick={() => importPlaylist(importUrl)}
                    disabled={importing || !importUrl.trim()}
                  >
                    {importing ? 'Importing…' : 'Import'}
                  </button>
                  <button type="button" className="btn-back-playlist" onClick={cancelImport} disabled={importing}>
                    Cancel
                  </button>
                  {importError ? (
                    <div className="playlist-input-hint playlist-import-error" role="alert">{importError}</div>
                  ) : (
                    <div className="playlist-input-hint">
                      Public and unlisted playlists. Copy the link from Share → Copy link.
                    </div>
                  )}
                </div>
              )}
              {showNewPlaylistInput && (
                <div className="new-playlist-entry">
                  <input
                    ref={playlistInputRef}
                    className="new-playlist-input"
                    value={newPlaylistName}
                    onChange={(e) => setNewPlaylistName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        submitNewPlaylist();
                      }
                      if (e.key === 'Escape') {
                        cancelNewPlaylist();
                      }
                    }}
                    placeholder="Playlist name"
                  />
                  <button type="button" className="btn-new-playlist-create" onClick={submitNewPlaylist}>
                    Create
                  </button>
                  <button type="button" className="btn-back-playlist" onClick={cancelNewPlaylist}>
                    Cancel
                  </button>
                  <div className="playlist-input-hint">{playlistCreateHint}</div>
                </div>
              )}
            </div>
          </div>

          {/* Back sits with the playlist's own actions rather than up in the header —
              it's where people look for it. Rendered for any open playlist, including
              an empty one, which has no "Add All" button to share the row with. */}
          {activePlaylist ? (
            <div
              className={`playlist-open-toolbar${
                activePlaylist.tracks.length > 0 ? '' : ' playlist-open-toolbar--no-action'
              }`}
            >
              <button type="button" className="btn-back-playlist" onClick={clearSelectedPlaylist}>
                ← Back
              </button>
              {/* Names longer than the row are truncated, so keep the full one in
                  the tooltip. */}
              <span className="playlist-open-title" title={activePlaylist.name}>
                {activePlaylist.name}
              </span>
              {activePlaylist.tracks.length > 0 ? (
                <button
                  type="button"
                  className="btn-add-all-queue"
                  onClick={() => addAllToQueue(activePlaylist)}
                >
                  + Add All to Queue
                </button>
              ) : null}
            </div>
          ) : null}

          {activePlaylist && importNotice?.playlistId === activePlaylist.id ? (
            <div className="playlist-import-notice" role="status">{importNotice.text}</div>
          ) : null}

          {activePlaylist ? (
            <div className="playlist-songs">
              {activePlaylist.tracks.length > 0 ? (
                activePlaylist.tracks.map((track, index) => (
                  <div
                    key={`${track.id}-${index}`}
                    className="playlist-song-item"
                    onContextMenu={(e) => handlePlaylistSongContextMenu(e, index)}
                    onTouchStart={(e) => {
                      const timer = setTimeout(() => {
                        const touch = e.touches?.[0];
                        setContextMenu({ x: touch?.clientX || 0, y: (touch?.clientY || 0) + 20, type: 'song', songIndex: index });
                      }, 500);
                      longPressTimerRef.current = timer;
                    }}
                    onTouchEnd={() => clearTimeout(longPressTimerRef.current)}
                    onTouchMove={() => clearTimeout(longPressTimerRef.current)}
                  >
                    <div className="playlist-item-info">
                      <div className="meta">#{index + 1}</div>
                      <div className="title">{track.title}</div>
                      <div className="artist">{track.artist}</div>
                    </div>
                    <div className="playlist-item-detail">{track.service === 'spotify' ? 'Spotify' : 'YouTube'}</div>
                    <button
                      type="button"
                      className="playlist-song-menu-btn"
                      title="Track options"
                      aria-label="Track options"
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        setContextMenu({ x: rect.left, y: rect.bottom + 4, type: 'song', songIndex: index });
                      }}
                    >
                      ⋮
                    </button>
                  </div>
                ))
              ) : (
                <div className="queue-empty">This playlist is empty.</div>
              )}
            </div>
          ) : (
            <div className="playlist-list">
              {playlists.length > 0 ? (
                playlists.map((playlist) => (
                  <div
                    key={playlist.id}
                    className="playlist-card"
                    onClick={() => handlePlaylistCardTap(playlist.id)}
                    onContextMenu={(e) => handlePlaylistCardContextMenu(e, playlist)}
                    onTouchStart={(e) => handlePlaylistCardTouchStart(e, playlist)}
                    onTouchEnd={clearPlaylistCardLongPress}
                    onTouchMove={clearPlaylistCardLongPress}
                    onTouchCancel={clearPlaylistCardLongPress}
                  >
                    <div>
                      <div className="playlist-card-title">{playlist.name}</div>
                      <div className="playlist-card-meta">{playlist.tracks.length} song{playlist.tracks.length !== 1 ? 's' : ''}</div>
                    </div>
                    <div className="playlist-card-arrow">›</div>
                  </div>
                ))
              ) : (
                <div className="queue-empty">No playlists yet. Create one to get started.</div>
              )}
            </div>
          )}
        </div>
      ) : activeTab === 'listeners' ? (
        <ListenersPanel
          members={members}
          djUserId={djUserId}
          selfUserId={selfUserId}
          roomKind={roomKind}
          canRename={canRename}
          listenerName={listenerName}
          onRename={onRename}
          onMakeDj={isDJ ? onMakeDj : undefined}
        />
      ) : activeTab === 'history' ? (
        <>
        {canManageHistory && (
          <div className="history-toolbar">
            <button
              type="button"
              className={`btn-history-clear${clearHistoryArmed ? ' armed' : ''}`}
              onClick={handleClearHistory}
              title={clearHistoryArmed
                ? 'Click again to clear deleted-song history for everyone in this room'
                : 'Clears deleted-song history for everyone in this room (click twice)'}
            >
              {clearHistoryArmed ? 'Confirm: clear for everyone' : 'Clear History'}
            </button>
          </div>
        )}
        <div className="search-results">
          {historyItems.length > 0 ? (
            historyItems.map((track, index) => {
              return (
                <div
                  key={`${track.id}-${track.deletedAt || index}`}
                  className="search-result-item history-item"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setContextMenu({
                      type: 'history-track',
                      track,
                      x: e.clientX,
                      y: e.clientY,
                    });
                  }}
                  onTouchStart={(e) => {
                    const timer = setTimeout(() => {
                      const touch = e.touches?.[0];
                      setContextMenu({
                        type: 'history-track',
                        track,
                        x: touch?.clientX || 0,
                        y: (touch?.clientY || 0) + 20,
                      });
                    }, 500);
                    longPressTimerRef.current = timer;
                  }}
                  onTouchEnd={() => clearTimeout(longPressTimerRef.current)}
                  onTouchMove={() => clearTimeout(longPressTimerRef.current)}
                >
                  {track.thumbnail && <img src={thumbSrc(track.thumbnail)} alt="" loading="lazy" />}
                  <div className="search-result-info">
                    <div className="title">
                      {track.title}
                      {Number(track.timesDeleted || 0) > 1 ? (
                        <span className="history-repeat-badge">updated x{track.timesDeleted}</span>
                      ) : null}
                    </div>
                    <div className="artist">
                      {track.artist || ''}
                      {track.service ? ` • ${track.service === 'spotify' ? 'Spotify' : 'YouTube'}` : ''}
                    </div>
                    {track.deletedAt ? (
                      <div className="history-removed-at">Removed {formatDeletedTime(track.deletedAt)}</div>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="history-more-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      setContextMenu({
                        type: 'history-track',
                        track,
                        x: rect.right,
                        y: rect.bottom + 4,
                      });
                    }}
                    title="More actions"
                    aria-label="More actions"
                  >
                    ⋯
                  </button>
                </div>
              );
            })
          ) : (
            <div className="queue-empty">No deleted songs in the last {historyRetentionDays} days.</div>
          )}
        </div>
        </>
      ) : (
        <div className="search-results">
          {playlistLinkOffer ? (
            <div className="playlist-link-offer">
              <div className="playlist-link-offer-text">
                {hasVideoId(playlistLinkOffer)
                  ? 'This song is part of a playlist. Import the whole playlist?'
                  : 'That’s a playlist link. Import it into your playlists?'}
              </div>
              <button
                type="button"
                className="btn-new-playlist-create"
                onClick={() => importPlaylist(playlistLinkOffer)}
                disabled={importing}
              >
                {importing ? 'Importing…' : 'Import playlist'}
              </button>
              {importError ? (
                <div className="playlist-import-error" role="alert">{importError}</div>
              ) : null}
            </div>
          ) : null}
          {results.map((track) => renderTrackRow(track))}
          {recsVisible && (
            <div className="recs" aria-live="polite">
              <div className="recs-header">
                <div>
                  <div className="recs-title">Recommended for you</div>
                  <div className="recs-sub">From what you search for and add on this device.</div>
                </div>
                {recs.status !== 'empty' && (
                  <button
                    type="button"
                    className="btn-recs-refresh"
                    onClick={loadRecommendations}
                    disabled={recs.status === 'loading'}
                  >
                    {recs.status === 'loading' ? 'Finding…' : '↻ Refresh'}
                  </button>
                )}
              </div>
              {recs.status === 'empty' ? (
                <div className="queue-empty">Add songs from your searches and recommendations will show up here.</div>
              ) : recs.items.length > 0 ? (
                recs.items.map((track) => renderTrackRow(track, { reason: track.reason }))
              ) : recs.status === 'error' ? (
                <div className="queue-empty">Couldn’t load recommendations right now. Try Refresh in a moment.</div>
              ) : recs.status === 'ready' ? (
                <div className="queue-empty">Nothing new to suggest yet. Add a few more songs.</div>
              ) : (
                <div className="queue-empty">Finding songs for you…</div>
              )}
              {recs.status !== 'empty' && (
                <button type="button" className="btn-recs-clear" onClick={handleClearRecs}>
                  {clearRecsArmed ? 'Tap again to clear' : 'Clear my recommendations'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {playlistDropdown && (
        <div
          ref={playlistDropdownRef}
          className="playlist-dropdown-menu"
          style={{ top: playlistDropdown.y, left: playlistDropdown.x }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="playlist-dropdown-header">Add to Playlist</div>
          {playlists.map((playlist) => (
            <button
              key={playlist.id}
              className="playlist-dropdown-item"
              onClick={() => {
                addSongToPlaylist(playlistDropdown.track, playlist.id);
                if (playlistDropdown.fromSearch) recordPick(playlistDropdown.track);
                setPlaylistDropdown(null);
              }}
            >
              {playlist.name}
            </button>
          ))}
          <div className="playlist-dropdown-divider"></div>
          <button
            className="playlist-dropdown-item"
            onClick={() => {
              createPlaylistFromSong(playlistDropdown.track);
              setPlaylistDropdown(null);
            }}
          >
            + New Playlist
          </button>
        </div>
      )}

      {contextMenu && (contextMenu.type === 'playlist' || (contextMenu.type === 'song' && activePlaylist) || contextMenu.type === 'history-track') && (
        <div
          ref={contextMenuRef}
          className="context-menu"
          style={{ top: contextMenu.y, left: contextMenu.x }}
          onClick={(e) => e.stopPropagation()}
        >
          {contextMenu.type === 'playlist' ? (
            <>
              {isDJ && (
                <button
                  onClick={() => {
                    playSelectedPlaylist();
                  }}
                >
                  ▶ Play Now
                </button>
              )}
              <button
                onClick={() => {
                  addAllToQueue(contextMenu.playlist);
                }}
              >
                + Add All to Queue
              </button>
              <button
                onClick={() => {
                  deleteSelectedPlaylist();
                }}
              >
                🗑 Delete Playlist
              </button>
            </>
          ) : null}
          {contextMenu.type === 'song' && activePlaylist ? (
            <>
              <button
                onClick={() => {
                  addSelectedPlaylistTrackToQueue(activePlaylist.tracks[contextMenu.songIndex]);
                }}
              >
                + Add to Queue
              </button>
              {isDJ && (
                <button
                  onClick={() => {
                    playSelectedPlaylistTrack(activePlaylist.tracks[contextMenu.songIndex]);
                  }}
                >
                  ▶ Play Now
                </button>
              )}
              <button
                onClick={() => {
                  deleteSongFromPlaylist(contextMenu.songIndex);
                }}
              >
                🗑 Delete from Playlist
              </button>
            </>
          ) : null}
          {contextMenu.type === 'history-track' && contextMenu.track ? (
            <>
              {isDJ && (
                <button
                  onClick={() => {
                    onPlayTrack(contextMenu.track);
                    closeContextMenu();
                  }}
                >
                  ▶ Play Now
                </button>
              )}
              <button
                onClick={() => {
                  handleAdd(contextMenu.track);
                  closeContextMenu();
                }}
                disabled={queuedIds.has(contextMenu.track.id)}
              >
                {queuedIds.has(contextMenu.track.id) ? '✓ Added to Queue' : '➕ Add to Queue'}
              </button>
              <button
                onClick={() => {
                  if (playlists.length === 0) {
                    createPlaylistFromSong(contextMenu.track);
                  } else {
                    setPlaylistDropdown({
                      track: contextMenu.track,
                      x: contextMenu.x,
                      y: contextMenu.y + 8,
                    });
                  }
                  setContextMenu(null);
                }}
              >
                📂 Add to Playlist
              </button>
            </>
          ) : null}
        </div>
      )}
      </>
      )}
    </div>
  );
}
