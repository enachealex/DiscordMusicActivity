import { useCallback, useEffect, useState } from 'react';
import './InstallAppBanner.css';

const META_URL = '/api/download/android/meta';
const APK_URL = '/api/download/android';
const DISMISSED_KEY = 'app-update-dismissed';
// The app can sit in the background for days playing music; look again when it
// comes back to the front, but not more often than this.
const RECHECK_MS = 60 * 60 * 1000;

function updatePlugin() {
  const cap = typeof window !== 'undefined' ? window.Capacitor : null;
  if (!cap) return null;
  const available = cap.isPluginAvailable ? cap.isPluginAvailable('AppUpdate') : !!cap.Plugins?.AppUpdate;
  return available ? cap.Plugins.AppUpdate : null;
}

// Shells before 1.4 have no AppUpdate plugin and cannot say which version they
// are, so they count as older than any published build that states its version.
async function installedVersionCode() {
  const plugin = updatePlugin();
  if (!plugin) return 0;
  try {
    const info = await plugin.getInfo();
    return Number(info?.versionCode) || 0;
  } catch {
    return 0;
  }
}

function readDismissed() {
  try {
    return Number(sessionStorage.getItem(DISMISSED_KEY)) || 0;
  } catch {
    return 0;
  }
}

function formatSize(bytes) {
  return Number.isFinite(bytes) && bytes > 0 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : '';
}

/**
 * Offers a newer build of the Android app from inside the app.
 *
 * The web content already updates itself — the app loads the live site — so this
 * only appears for the rare release that changes the native shell. Android always
 * has the user confirm a sideloaded install, so "Update" downloads the APK and
 * opens the system installer rather than updating silently.
 */
export default function AppUpdatePrompt() {
  const [latest, setLatest] = useState(null); // { versionCode, versionName, sizeBytes }
  const [legacy] = useState(() => !updatePlugin());
  const [dismissedCode, setDismissedCode] = useState(readDismissed);
  const [state, setState] = useState({ phase: 'idle' }); // idle | downloading | installer | error

  const check = useCallback(async () => {
    try {
      const res = await fetch(META_URL, { cache: 'no-store' });
      const meta = res.ok ? await res.json() : null;
      if (!meta?.available || !Number.isInteger(meta.versionCode)) return;
      const installed = await installedVersionCode();
      setLatest(meta.versionCode > installed ? meta : null);
    } catch {
      // Offline or no APK published: keep whatever we last knew.
    }
  }, []);

  useEffect(() => {
    // iOS has no sideloaded APK to offer. Capacitor is present there too, so
    // gate on the Android shell rather than on Capacitor itself.
    if (window.Capacitor?.getPlatform?.() !== 'android') return undefined;
    check();
    let lastCheck = Date.now();
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastCheck > RECHECK_MS) {
        lastCheck = Date.now();
        check();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [check]);

  if (!latest || latest.versionCode === dismissedCode) return null;

  function dismiss() {
    try {
      sessionStorage.setItem(DISMISSED_KEY, String(latest.versionCode));
    } catch {
      // Storage blocked: it just hides for this render.
    }
    setDismissedCode(latest.versionCode);
  }

  async function update() {
    const plugin = updatePlugin();
    if (!plugin) return;
    setState({ phase: 'downloading', percent: 0 });
    let listener = null;
    try {
      listener = await plugin.addListener('progress', ({ loaded, total }) => {
        if (total > 0) setState({ phase: 'downloading', percent: Math.min(100, Math.round((loaded / total) * 100)) });
      });
      await plugin.install({ url: new URL(APK_URL, document.baseURI).href });
      setState({ phase: 'installer' });
    } catch (err) {
      setState({ phase: 'error', message: err?.message || 'The update could not be downloaded.' });
    } finally {
      listener?.remove?.();
    }
  }

  const size = formatSize(latest.sizeBytes);
  const title = `Update available: Vault Music ${latest.versionName}`;
  let sub = size ? `APK · ${size}` : '';
  let action = null;

  // target="_blank" hands the link to the phone's browser (MainActivity's
  // onCreateWindow); a plain link to the APK does nothing inside the WebView.
  const browserLink = (label) => (
    <a className="ib-action" href={APK_URL} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );

  if (legacy) {
    sub = 'Opens in your browser. Open the download, then tap Update.';
    action = browserLink('Update');
  } else if (state.phase === 'downloading') {
    sub = 'Downloading the update…';
    action = (
      <button className="ib-action" disabled>
        {state.percent}%
      </button>
    );
  } else if (state.phase === 'installer') {
    sub = 'Tap Update in Android’s installer. If it says installs are blocked, allow Vault Music, then tap Retry.';
    action = (
      <button className="ib-action" onClick={update}>
        Retry
      </button>
    );
  } else if (state.phase === 'error') {
    sub = `${state.message} You can also get it through your browser.`;
    action = browserLink('Browser');
  } else {
    action = (
      <button className="ib-action" onClick={update}>
        Update
      </button>
    );
  }

  return (
    <div className="install-banner app-update-prompt" role="status" aria-live="polite">
      <div className="install-banner-row">
        <div className="ib-text">
          <div className="ib-title">{title}</div>
          {sub && <div className="ib-sub">{sub}</div>}
        </div>
        {action}
        {state.phase !== 'downloading' && (
          <button className="ib-close" onClick={dismiss} aria-label="Remind me later">
            ×
          </button>
        )}
      </div>
    </div>
  );
}
