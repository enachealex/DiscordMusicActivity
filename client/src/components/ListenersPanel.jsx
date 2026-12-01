import { useEffect, useRef, useState } from 'react';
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

// How long a finger has to stay down to count as a long-press, and how far it may
// drift before it counts as a scroll instead.
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

// Who is in the room right now. One row per listener — someone on a phone and a
// laptop is one person on two devices.
//
// The DJ can hand the role to someone else: right-click a listener (long-press on
// a phone, or focus the row and press Enter) to open a small menu under the row.
export default function ListenersPanel({
  members = [],
  djUserId,
  selfUserId,
  roomKind,
  canRename,
  listenerName,
  onRename,
  onMakeDj,
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [menuFor, setMenuFor] = useState(null); // userId whose menu is open
  const press = useRef(null);
  const menuRef = useRef(null);

  const canHandOff = typeof onMakeDj === 'function' && !!selfUserId && djUserId === selfUserId;
  const others = members.filter((m) => m.userId !== selfUserId);

  const rank = (m) => (m.userId === djUserId ? 0 : m.userId === selfUserId ? 1 : 2);
  const sorted = [...members].sort(
    (a, b) => rank(a) - rank(b) || displayName(a).localeCompare(displayName(b))
  );

  // Close the menu if it no longer applies: the person left, or we stopped being DJ.
  const menuMember = canHandOff ? others.find((m) => m.userId === menuFor) : null;
  useEffect(() => {
    if (menuFor && !menuMember) setMenuFor(null);
  }, [menuFor, menuMember]);

  // Tap/click anywhere else, or Escape, closes it.
  useEffect(() => {
    if (!menuFor) return undefined;
    const onPointerDown = (e) => {
      if (!menuRef.current?.contains(e.target)) setMenuFor(null);
    };
    const onKey = (e) => e.key === 'Escape' && setMenuFor(null);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuFor]);

  // Focus the menu's action so keyboard users land on it.
  useEffect(() => {
    if (menuFor) menuRef.current?.querySelector('button')?.focus();
  }, [menuFor]);

  useEffect(() => () => clearTimeout(press.current?.timer), []);

  function cancelPress() {
    clearTimeout(press.current?.timer);
    press.current = null;
  }

  // iOS Safari never fires contextmenu for a long-press, so time the touch
  // ourselves. Android fires both; opening the same menu twice is harmless.
  function startPress(e, userId) {
    const t = e.touches?.[0];
    if (!t) return;
    cancelPress();
    press.current = {
      x: t.clientX,
      y: t.clientY,
      timer: setTimeout(() => {
        press.current = null;
        setMenuFor(userId);
      }, LONG_PRESS_MS),
    };
  }

  function movePress(e) {
    const t = e.touches?.[0];
    const p = press.current;
    if (!t || !p) return;
    if (Math.hypot(t.clientX - p.x, t.clientY - p.y) > LONG_PRESS_SLOP_PX) cancelPress();
  }

  function handOff(userId) {
    setMenuFor(null);
    onMakeDj?.(userId);
  }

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
            const actionable = canHandOff && !isSelf;
            const open = actionable && menuFor === m.userId;
            const rowProps = actionable
              ? {
                  tabIndex: 0,
                  'aria-haspopup': 'menu',
                  'aria-expanded': open,
                  title: `Right-click or long-press to make ${name} the DJ`,
                  onContextMenu: (e) => {
                    e.preventDefault();
                    cancelPress();
                    setMenuFor(m.userId);
                  },
                  onTouchStart: (e) => startPress(e, m.userId),
                  onTouchMove: movePress,
                  onTouchEnd: cancelPress,
                  onTouchCancel: cancelPress,
                  onKeyDown: (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setMenuFor(open ? null : m.userId);
                    }
                  },
                }
              : {};
            return (
              <li key={m.userId} className="listener-item">
                <div
                  className={`listener-row${isSelf ? ' listener-row--self' : ''}${
                    actionable ? ' listener-row--actionable' : ''
                  }${open ? ' listener-row--menu-open' : ''}`}
                  {...rowProps}
                >
                  <span className="listener-avatar" aria-hidden="true">
                    {name.charAt(0).toUpperCase()}
                  </span>
                  <span className="listener-name" title={name}>{name}</span>
                  <span className="listener-tags">
                    {m.userId === djUserId && <span className="listener-tag listener-tag--dj">DJ</span>}
                    {isSelf && <span className="listener-tag">You</span>}
                    {m.devices > 1 && <span className="listener-tag">{m.devices} devices</span>}
                  </span>
                </div>
                {open && (
                  <div className="listener-menu" role="menu" aria-label={`Actions for ${name}`} ref={menuRef}>
                    <button type="button" role="menuitem" className="listener-menu-item" onClick={() => handOff(m.userId)}>
                      Make {name} the DJ
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {canHandOff && others.length > 0 && (
        <div className="listeners-hint">Right-click or long-press someone to make them the DJ.</div>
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
