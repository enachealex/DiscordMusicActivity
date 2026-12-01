// The name a web or Android listener goes by in a Listen Together party.
//
// Asked for once, the first time they join a party, and kept on this device so the
// next party already knows them. Solo listeners are never asked. LAN Party and
// Discord supply their own names, so this is only used where nothing else does.

const NAME_KEY = 'listener-name';
// "Not now" lasts for this browser session, so a skipped prompt doesn't come back
// on every reconnect but is offered again another day.
const DISMISSED_KEY = 'listener-name-dismissed';

export const MAX_NAME_LENGTH = 32;

// Same rule the server applies; trimming here too keeps what the listener sees in
// the box identical to what everyone else sees in the list.
export function cleanListenerName(name) {
  return String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LENGTH);
}

export function loadListenerName() {
  try {
    return cleanListenerName(localStorage.getItem(NAME_KEY));
  } catch {
    return '';
  }
}

export function saveListenerName(name) {
  const clean = cleanListenerName(name);
  if (!clean) return '';
  try {
    localStorage.setItem(NAME_KEY, clean);
  } catch {
    // Private mode or quota — the name still applies for this visit.
  }
  return clean;
}

export function isNamePromptDismissed() {
  try {
    return sessionStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function dismissNamePrompt() {
  try {
    sessionStorage.setItem(DISMISSED_KEY, '1');
  } catch {
    // ignore
  }
}
