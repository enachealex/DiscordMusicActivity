# Mobile apps (`mobile/`)

A [Capacitor](https://capacitorjs.com) shell that runs the live web app —
`https://discordmusic.thejumpvault.com` — as an installable Android app and as
an iOS app.

The native packages contain no copy of the UI. They load the same site the
browser does (`server.url` in `capacitor.config.json`), so **anything you deploy
to the server appears in the apps immediately — no rebuild, no reinstall.** You
only rebuild to change native things: app name, icon, permissions, target SDK.

That is the right shape here because the app can't work offline anyway: the queue,
DJ state, search, and YouTube audio all live on the server behind Socket.IO.

## Build the APK

Requires JDK 21 (Android Studio bundles one at `jbr/`) and the Android SDK.

```bash
cd mobile/android && ./gradlew assembleDebug
```

On Windows, if `JAVA_HOME` isn't set:

```bash
JAVA_HOME="/c/Program Files/Android/Android Studio/jbr" ./gradlew.bat assembleDebug
```

Output: `mobile/android/app/build/outputs/apk/debug/app-debug.apk` (~5 MB).

Install it by copying the file to a phone and opening it (allow "install unknown
apps" for whatever app opens it), or over USB with `adb install -r <apk>`.

A debug APK is signed with the shared Android debug key. That's fine for
sideloading to your own devices. For a Play Store upload or a stable
update-in-place identity, sign a release build with your own keystore — see
"Release signing" below.

## Publishing the APK to the website

Mobile web visitors on Android see a "Get the Android app" banner that downloads
this APK from the server. To ship a new build:

```bash
cd mobile/android && ./gradlew assembleDebug
cd .. && npm run publish:apk        # copies it to server/downloads/JumpVaultMusic.apk
```

Then commit `server/downloads/JumpVaultMusic.apk` and deploy — `recover.sh` pulls
it with the rest of the repo. The server exposes it at `/download/android`, and
`/download/android/meta` reports whether it exists, so a server without the file
simply shows no banner instead of a broken link.

Add `release` to publish a signed build instead: `npm run publish:apk -- release`.

### In-app updates (1.4 and later)

Bump `versionCode` and `versionName` in `android/app/build.gradle` for every
published build. `publish:apk` writes `server/downloads/JumpVaultMusic.json` with
the built APK's version (taken from Gradle's `output-metadata.json`); commit it
with the APK. `/download/android/meta` returns that version, and the installed app
compares it with its own:

- **1.4+** has the native `AppUpdate` plugin
  ([`AppUpdatePlugin.java`](android/app/src/main/java/com/thejumpvault/discordmusic/AppUpdatePlugin.java)).
  "Update" downloads the APK inside the app, checks it is a newer build of this
  same package, and opens Android's installer. The user still taps Update there:
  Android never installs a sideloaded app silently. The first time, Android asks
  them to allow installs from Vault Music.
- **1.3 and older** cannot report a version, so they always count as older. Their
  prompt opens the APK in the phone's browser instead (`target="_blank"`, see
  `MainActivity` below).

No version file means no prompt, so publishing an APK without it is harmless.

Only web-only changes never need any of this: the app loads the live site, so
those reach phones on the next launch. A new APK is only for native changes.

**Keep the signing key.** Android refuses an update signed with a different key.
Published builds so far are debug builds signed with the debug keystore on the
machine that built them (`%USERPROFILE%\.android\debug.keystore`). Building on
another machine, or losing that file, means installed apps can no longer update
and users have to uninstall first. Back that file up, or switch to release
signing (below) — which itself is a one-time uninstall for everyone.

## iOS

`ios/` is the same shell as Android: it loads the live site, so web deploys
reach iPhone and iPad with no rebuild. Capacitor 8 uses Swift Package Manager
here, so there is no CocoaPods step.

Requires a Mac with Xcode. Simulator builds do not need a paid Apple Developer
account. Installing on a real device, TestFlight, and the App Store do.

```bash
cd mobile
npm install
npx cap sync ios
npx cap open ios
```

Then pick an iPhone simulator in Xcode and run. From the command line:

```bash
cd mobile/ios/App
xcodebuild -project App.xcodeproj -scheme App -sdk iphonesimulator \
  -destination 'platform=iOS Simulator,name=iPhone 27.2' \
  -derivedDataPath build
```

`target="_blank"` links (Spotify sign-in, "Add to Discord") open in Safari.
Capacitor already does that on iOS; Android needs the custom chrome client in
`MainActivity`. Lock-screen controls come from the same Media Session plugin
the Android app uses, and `UIBackgroundModes` includes `audio` so playback can
continue after the listener leaves the app.

Until the app is on the App Store, iPhone users can still install the site as a
home-screen web app (Safari → Share → Add to Home Screen). That path is powered
by `client/public/manifest.webmanifest` and the `apple-*` meta tags in
`client/index.html`.

## Icons and splash

`assets/vinyl.svg` is the source mark (the client's `favicon.svg`, with the ♪
redrawn as paths so rasterising doesn't depend on an installed font). One command
regenerates both the Android launcher icons and the website's PWA / Apple
touch icons, so the app and the home-screen shortcut always match:

```bash
npm run icons
```

That runs `scripts/gen-icons.mjs` (SVG → PNGs in `assets/` and `client/public/`)
followed by `capacitor-assets generate --android --ios` (PNGs → Android
`res/` and the iOS asset catalog).

## Changing the server it points at

Edit `server.url` and `server.allowNavigation` in `capacitor.config.json`, then:

```bash
cd mobile && npx cap sync
```

For local testing against a dev machine, point `server.url` at
`http://<your-lan-ip>:3001` and set `"cleartext": true` (plain HTTP is blocked
otherwise). Don't ship that.

## Native tweaks that matter

- [`MainActivity.java`](android/app/src/main/java/com/thejumpvault/discordmusic/MainActivity.java)
  routes `target="_blank"` links (Spotify sign-in, "Add to Discord") to the system
  browser. A plain WebView ignores those clicks. Spotify's token still comes back
  to the app because the server emits it over Socket.IO to the originating socket
  id, not just via the popup's `window.opener`.
- `AppUpdatePlugin.java` (registered in `MainActivity`) powers the in-app update
  prompt; see "In-app updates" above. It only downloads from the app's own
  `server.url` host.
- Capacitor already disables the WebView's media-gesture requirement, so autoplay
  works without extra config.
- `www/offline.html` is shown if the server can't be reached (`server.errorPath`).
- On iOS, `AppDelegate` claims an `AVAudioSession` playback category so
  background audio is allowed, matching the `audio` background mode in
  `Info.plist`.

## Known limits

- **Background audio is best-effort.** The Media Session plugin puts play/pause
  on the lock screen once the listener opts in. Android can still reclaim the
  process; iOS can still suspend a WebView that is not actually playing.
- **Spotify playback needs Premium**, same as on the web.
- This wraps a website, so Google Play's "minimum functionality" policy and
  Apple's App Store Review Guideline 4.2 may reject it as-is. Sideloading on
  Android is unaffected. iOS has no sideload path.

## Release signing

Generate a keystore yourself (pick your own password — don't reuse one):

```bash
keytool -genkey -v -keystore mobile/android/app/release.keystore -alias jumpvault -keyalg RSA -keysize 2048 -validity 10000
```

Then add `signingConfigs` to `android/app/build.gradle` referencing it and run
`./gradlew assembleRelease`. Keep the keystore backed up — losing it means you can
never update an installed app in place.
