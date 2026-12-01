package com.thejumpvault.discordmusic;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Lets the web app update this sideloaded shell from inside the app.
 *
 * The web content already updates itself (the app loads the live site), so this is
 * only for the rare release that changes the native shell. Android never lets a
 * sideloaded app install silently: install() downloads the new APK and opens the
 * system installer, where the user still taps "Update".
 *
 * Exposed to the page as window.Capacitor.Plugins.AppUpdate. Its presence is also
 * how the page tells a 1.4+ shell from an older one that cannot report a version.
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {

    private static final String APK_MIME = "application/vnd.android.package-archive";
    private static final long MAX_APK_BYTES = 200L * 1024 * 1024;

    private volatile boolean downloading = false;

    @PluginMethod
    public void getInfo(PluginCall call) {
        try {
            PackageInfo info = installedPackage();
            JSObject ret = new JSObject();
            ret.put("versionCode", versionCodeOf(info));
            ret.put("versionName", info.versionName);
            ret.put("canInstall", canRequestInstalls());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Could not read the app version", e);
        }
    }

    /**
     * Downloads the APK at `url` and hands it to Android's installer. Resolves once
     * the installer has been opened; emits "progress" events ({ loaded, total })
     * while downloading.
     */
    @PluginMethod
    public void install(PluginCall call) {
        final String url = call.getString("url");
        final Uri target = url == null ? null : Uri.parse(url);
        if (!isOwnServer(target)) {
            call.reject("Updates can only come from this app's own server");
            return;
        }
        if (downloading) {
            call.reject("An update is already downloading");
            return;
        }
        downloading = true;

        new Thread(() -> {
            try {
                File apk = download(target.toString());
                checkIsNewerSelf(apk);
                new Handler(Looper.getMainLooper()).post(() -> {
                    try {
                        openInstaller(apk);
                        call.resolve();
                    } catch (Exception e) {
                        call.reject("Could not open the installer: " + e.getMessage(), e);
                    }
                });
            } catch (Exception e) {
                call.reject(e.getMessage() == null ? "Download failed" : e.getMessage(), e);
            } finally {
                downloading = false;
            }
        }, "app-update-download").start();
    }

    /** Only the host the WebView itself loads (capacitor.config.json server.url). */
    private boolean isOwnServer(Uri url) {
        if (url == null || !"https".equals(url.getScheme())) return false;
        Uri app = Uri.parse(getBridge().getServerUrl() != null ? getBridge().getServerUrl() : "");
        return app.getHost() != null && app.getHost().equalsIgnoreCase(url.getHost());
    }

    private File download(String url) throws Exception {
        File dir = new File(getContext().getCacheDir(), "updates");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new Exception("Could not make room for the download");
        File part = new File(dir, "update.apk.part");
        File apk = new File(dir, "update.apk");

        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(30000);
        conn.setRequestProperty("Cache-Control", "no-cache");
        try {
            int status = conn.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) throw new Exception("Download failed (HTTP " + status + ")");
            long total = conn.getContentLengthLong();
            if (total > MAX_APK_BYTES) throw new Exception("The download is unexpectedly large");

            long loaded = 0;
            long lastReport = 0;
            byte[] buf = new byte[64 * 1024];
            try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(part)) {
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    loaded += n;
                    if (loaded > MAX_APK_BYTES) throw new Exception("The download is unexpectedly large");
                    long now = System.currentTimeMillis();
                    if (now - lastReport > 250) {
                        lastReport = now;
                        reportProgress(loaded, total);
                    }
                }
            }
            reportProgress(loaded, total);
        } finally {
            conn.disconnect();
        }

        if (apk.exists() && !apk.delete()) throw new Exception("Could not replace an earlier download");
        if (!part.renameTo(apk)) throw new Exception("Could not save the download");
        return apk;
    }

    private void reportProgress(long loaded, long total) {
        JSObject data = new JSObject();
        data.put("loaded", loaded);
        data.put("total", total);
        notifyListeners("progress", data);
    }

    /**
     * Refuse anything that is not a newer build of this same app. Android would
     * reject a different signature anyway, but this catches a wrong or stale file
     * before the user is shown an installer screen that can only fail.
     */
    private void checkIsNewerSelf(File apk) throws Exception {
        PackageManager pm = getContext().getPackageManager();
        PackageInfo downloaded = pm.getPackageArchiveInfo(apk.getAbsolutePath(), 0);
        if (downloaded == null) throw new Exception("The downloaded file is not a valid app");
        String self = getContext().getPackageName();
        if (!self.equals(downloaded.packageName)) throw new Exception("The downloaded file is a different app");
        if (versionCodeOf(downloaded) <= versionCodeOf(installedPackage())) {
            throw new Exception("You already have this version");
        }
    }

    private void openInstaller(File apk) {
        Context ctx = getContext();
        Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", apk);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, APK_MIME);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(intent);
    }

    private boolean canRequestInstalls() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        return getContext().getPackageManager().canRequestPackageInstalls();
    }

    private PackageInfo installedPackage() throws PackageManager.NameNotFoundException {
        Context ctx = getContext();
        return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
    }

    @SuppressWarnings("deprecation")
    private static long versionCodeOf(PackageInfo info) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : info.versionCode;
    }
}
