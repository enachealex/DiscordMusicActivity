import { useEffect, useRef, useState } from 'react';
import { MAX_NAME_LENGTH, cleanListenerName } from '../listenerName.js';

// Shown once when a web or Android listener joins a Listen Together party, so the
// others see a name in the Listeners tab instead of "Guest". An in-page prompt
// rather than window.prompt(), which does nothing inside LAN Party's sandboxed frame.
export default function NamePrompt({ onSave, onDismiss }) {
  const [value, setValue] = useState('');
  const inputRef = useRef(null);
  const clean = cleanListenerName(value);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  function save(e) {
    e.preventDefault();
    if (clean) onSave(clean);
  }

  return (
    <form className="name-prompt" onSubmit={save}>
      <label className="name-prompt-label" htmlFor="name-prompt-input">
        What should others in this party call you?
      </label>
      <div className="name-prompt-row">
        <input
          id="name-prompt-input"
          ref={inputRef}
          className="new-playlist-input"
          value={value}
          maxLength={MAX_NAME_LENGTH}
          onChange={(e) => setValue(e.target.value)}
          placeholder="Your name"
          autoComplete="nickname"
        />
        <button type="submit" className="btn-new-playlist-create" disabled={!clean}>
          Save
        </button>
        <button type="button" className="btn-back-playlist" onClick={onDismiss}>
          Not now
        </button>
      </div>
    </form>
  );
}
