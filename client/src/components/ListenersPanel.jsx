import { useState } from 'react';
import { MAX_NAME_LENGTH, cleanListenerName } from '../listenerName.js';

// "Dev User" is the placeholder every unnamed web visitor connects with (and what
// Discord falls back to while its sign-in is unavailable). It names nobody.
function displayName(member) {
  const name = String(member?.username || '').trim();
  return !name || name === 'Dev User' ? 'Guest' : name;
}

const ROOM_NOTES = {
  solo: 'Just you. Start a Listen Together party to listen with others.',
  lt: 'Everyone in this Listen Together party.',
  discord: 'Everyone in this voice channel who has the app open.',
  lanparty: 'Everyone in this LAN Party voice channel who has the app open.',
};

// Who is in the room right now. One row per listener — someone on a phone and a
// laptop is one person on two devices.
export default function ListenersPanel({
  members = [],
  djUserId,
  selfUserId,
  roomKind,
  canRename,
  listenerName,
  onRename,
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const rank = (m) => (m.userId === djUserId ? 0 : m.userId === selfUserId ? 1 : 2);
  const sorted = [...members].sort(
    (a, b) => rank(a) - rank(b) || displayName(a).localeCompare(displayName(b))
  );

  function startEditing() {
    setDraft(listenerName || '');
    setEditing(true);
  }

  function save(e) {
    e.preventDefault();
    const clean = cleanListenerName(draft);
    if (!clean) return;
    onRename?.(clean);
    setEditing(false);
  }

  return (
    <div className="listeners-panel">
      <div className="listeners-header">
        <div className="playlist-manager-title">
          Listening now{members.length > 0 ? ` · ${members.length}` : ''}
        </div>
        <div className="playlist-manager-description">{ROOM_NOTES[roomKind] || ''}</div>
      </div>

      {sorted.length === 0 ? (
        <div className="queue-empty">Connecting…</div>
      ) : (
        <ul className="listeners-list">
          {sorted.map((m) => {
            const isSelf = m.userId === selfUserId;
            const name = displayName(m);
            return (
              <li key={m.userId} className={`listener-row${isSelf ? ' listener-row--self' : ''}`}>
                <span className="listener-avatar" aria-hidden="true">
                  {name.charAt(0).toUpperCase()}
                </span>
                <span className="listener-name" title={name}>{name}</span>
                <span className="listener-tags">
                  {m.userId === djUserId && <span className="listener-tag listener-tag--dj">DJ</span>}
                  {isSelf && <span className="listener-tag">You</span>}
                  {m.devices > 1 && <span className="listener-tag">{m.devices} devices</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {canRename &&
        (editing ? (
          <form className="new-playlist-entry listeners-rename" onSubmit={save}>
            <input
              className="new-playlist-input"
              value={draft}
              maxLength={MAX_NAME_LENGTH}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
              placeholder="Your name"
              autoComplete="nickname"
              autoFocus
            />
            <button type="submit" className="btn-new-playlist-create" disabled={!cleanListenerName(draft)}>
              Save
            </button>
            <button type="button" className="btn-back-playlist" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <button type="button" className="btn-import-playlist listeners-rename-btn" onClick={startEditing}>
            {listenerName ? 'Change your name' : 'Set your name'}
          </button>
        ))}
    </div>
  );
}
