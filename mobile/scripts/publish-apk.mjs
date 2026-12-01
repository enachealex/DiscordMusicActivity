// Copies a built APK to server/downloads/ so the website can serve it from
// /download/android. Run after assembleDebug / assembleRelease.
//   npm run publish:apk            # debug build
//   npm run publish:apk -- release # release build
import { copyFile, mkdir, readFile, stat, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const here = dirname(fileURLToPath(import.meta.url));
const variant = process.argv[2] === 'release' ? 'release' : 'debug';

const source = join(here, '..', 'android', 'app', 'build', 'outputs', 'apk', variant, `app-${variant}.apk`);
const destDir = join(here, '..', '..', 'server', 'downloads');
const dest = join(destDir, 'JumpVaultMusic.apk');
// Read by the server's /download/android/meta, which the installed app compares
// against its own version to offer an in-app update.
const versionDest = join(destDir, 'JumpVaultMusic.json');
const metadataPath = join(dirname(source), 'output-metadata.json');

try {
  await stat(source);
} catch {
  console.error(`No ${variant} APK at:\n  ${source}\n\nBuild it first:  cd mobile/android && ./gradlew assemble${variant[0].toUpperCase()}${variant.slice(1)}`);
  process.exit(1);
}

await mkdir(destDir, { recursive: true });
await copyFile(source, dest);

// Gradle writes the built APK's real version here; trusting it over build.gradle
// means the published number always matches the file next to it.
const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
const element = metadata.elements?.[0];
if (!Number.isInteger(element?.versionCode) || !element?.versionName) {
  console.error(`No versionCode/versionName in ${metadataPath}`);
  process.exit(1);
}
await writeFile(
  versionDest,
  JSON.stringify({ versionCode: element.versionCode, versionName: element.versionName }, null, 2) + '\n'
);

const { size } = await stat(dest);
console.log(`Published ${variant} APK ${element.versionName} (code ${element.versionCode}) -> server/downloads/JumpVaultMusic.apk (${(size / 1024 / 1024).toFixed(1)} MB)`);
console.log('Commit it and deploy the server for the download link to go live.');
