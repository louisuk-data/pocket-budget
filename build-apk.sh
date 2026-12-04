#!/usr/bin/env bash
# Builds the Android app (a thin wrapper around the web files) and writes PocketBudget.apk
set -euo pipefail
A=android
mkdir -p $A/app/src/main/java/uk/pocketbudget/app $A/app/src/main/res/mipmap-xxxhdpi .ks
cp icon-192.png $A/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png
# Signing key: created once and kept in the Actions cache so later builds can update the installed app
if [ ! -f .ks/release.keystore ]; then
  openssl rand -base64 18 | tr -d '/+=' > .ks/pass.txt
  keytool -genkeypair -alias pocketbudget -keyalg RSA -keysize 2048 -validity 10000 -keystore .ks/release.keystore -storetype PKCS12 -storepass "$(cat .ks/pass.txt)" -keypass "$(cat .ks/pass.txt)" -dname "CN=Pocket Budget"
fi
cp .ks/release.keystore $A/app/release.keystore
export KS_PASS="$(cat .ks/pass.txt)"

cat > $A/settings.gradle <<'GRADLE_EOF'
pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement { repositories { google(); mavenCentral() } }
rootProject.name = "PocketBudget"
include ':app'
GRADLE_EOF

cat > $A/build.gradle <<'GRADLE_EOF'
plugins { id 'com.android.application' version '8.5.2' apply false }
GRADLE_EOF

cat > $A/gradle.properties <<'GRADLE_EOF'
org.gradle.jvmargs=-Xmx2g
GRADLE_EOF

cat > $A/app/build.gradle <<'GRADLE_EOF'
plugins { id 'com.android.application' }
android {
    namespace 'uk.pocketbudget.app'
    compileSdk 34
    defaultConfig {
        applicationId 'uk.pocketbudget.app'
        minSdk 24
        targetSdk 34
        versionCode 4
        versionName '1.3'
    }
    signingConfigs {
        release {
            storeFile file('release.keystore')
            storePassword System.getenv('KS_PASS')
            keyAlias 'pocketbudget'
            keyPassword System.getenv('KS_PASS')
        }
    }
    buildTypes {
        release {
            signingConfig signingConfigs.release
            minifyEnabled false
        }
    }
    compileOptions {
        sourceCompatibility JavaVersion.VERSION_17
        targetCompatibility JavaVersion.VERSION_17
    }
}

GRADLE_EOF

cat > $A/app/src/main/AndroidManifest.xml <<'XML_EOF'
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application
        android:label="Pocket Budget"
        android:icon="@mipmap/ic_launcher"
        android:allowBackup="true"
        android:theme="@android:style/Theme.DeviceDefault.NoActionBar">
        <activity
            android:name=".MainActivity"
            android:exported="true"
            android:configChanges="orientation|screenSize|keyboardHidden|smallestScreenSize|screenLayout|uiMode">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
        <provider
            android:name=".ReceiptProvider"
            android:authorities="uk.pocketbudget.app.receipt"
            android:exported="false"
            android:grantUriPermissions="true" />
    </application>
</manifest>
XML_EOF

cat > $A/app/src/main/java/uk/pocketbudget/app/MainActivity.java <<'JAVA_EOF'
package uk.pocketbudget.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

public class MainActivity extends Activity {
    private static final int PICK = 1, SAVE = 2;
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private Uri camUri;
    private byte[] pendingBytes;

    // Lets the web app save exports and backups: Android asks where to put the file.
    public class Bridge {
        // Matches the phone's top and bottom bars to the theme chosen in the app.
        @JavascriptInterface
        public void setBarColor(final String hex, final boolean light) {
            runOnUiThread(() -> {
                try {
                    int c = Color.parseColor(hex);
                    getWindow().setStatusBarColor(c);
                    getWindow().setNavigationBarColor(c);
                    web.setBackgroundColor(c);
                    int f = 0;
                    if (light) { f |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR; if (android.os.Build.VERSION.SDK_INT >= 26) f |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR; }
                    getWindow().getDecorView().setSystemUiVisibility(f);
                } catch (Exception e) { }
            });
        }
        @JavascriptInterface
        public void saveFile(final String name, final String mime, final String text) {
            save(name, mime, text == null ? new byte[0] : text.getBytes(StandardCharsets.UTF_8));
        }
        // Excel and PDF files arrive as base64 because they are not plain text.
        @JavascriptInterface
        public void saveFileBase64(final String name, final String mime, final String b64) {
            try { save(name, mime, Base64.decode(b64, Base64.DEFAULT)); }
            catch (Exception e) { runOnUiThread(() -> Toast.makeText(MainActivity.this, "Could not read the file", Toast.LENGTH_LONG).show()); }
        }
        private void save(final String name, final String mime, final byte[] bytes) {
            runOnUiThread(() -> {
                pendingBytes = bytes;
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType(mime == null || mime.isEmpty() ? "text/plain" : mime);
                i.putExtra(Intent.EXTRA_TITLE, name);
                try { startActivityForResult(i, SAVE); }
                catch (Exception e) { pendingBytes = null; Toast.makeText(MainActivity.this, "Could not open the save screen", Toast.LENGTH_LONG).show(); }
            });
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.parseColor("#f7f8f7"));
        getWindow().setNavigationBarColor(Color.parseColor("#f7f8f7"));
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#f7f8f7"));
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        web.addJavascriptInterface(new Bridge(), "PocketBudgetAndroid");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if ("louisuk-data.github.io".equals(u.getHost())) return false;
                startActivity(new Intent(Intent.ACTION_VIEW, u));
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView v, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this).setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
            @Override
            public boolean onJsConfirm(WebView v, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this).setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setNegativeButton("Cancel", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                camUri = null;
                boolean image = false;
                for (String t : p.getAcceptTypes()) if (t != null && t.startsWith("image")) image = true;
                Intent camera = null;
                if (image) {
                    ReceiptProvider.file(MainActivity.this).delete();
                    camUri = Uri.parse("content://" + ReceiptProvider.AUTH + "/receipt.jpg");
                    camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                    camera.putExtra(MediaStore.EXTRA_OUTPUT, camUri);
                    camera.setClipData(ClipData.newRawUri("receipt", camUri));
                    camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType(image ? "image/*" : "*/*");
                Intent go;
                if (camera != null && p.isCaptureEnabled()) go = camera;
                else {
                    go = Intent.createChooser(pick, image ? "Receipt photo" : "Choose a file");
                    if (camera != null) go.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{camera});
                }
                try { startActivityForResult(go, PICK); }
                catch (Exception e) {
                    try { startActivityForResult(Intent.createChooser(pick, "Choose a file"), PICK); }
                    catch (Exception e2) { fileCallback.onReceiveValue(null); fileCallback = null; }
                }
                return true;
            }
        });
        web.loadUrl("https://louisuk-data.github.io/pocket-budget/");
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == PICK && fileCallback != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK) {
                if (data != null && data.getData() != null) result = new Uri[]{data.getData()};
                else if (camUri != null && ReceiptProvider.file(this).length() > 0) result = new Uri[]{camUri};
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
        }
        if (requestCode == SAVE) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null && pendingBytes != null) {
                try (OutputStream o = getContentResolver().openOutputStream(data.getData())) {
                    o.write(pendingBytes);
                    Toast.makeText(this, "Saved", Toast.LENGTH_SHORT).show();
                } catch (Exception e) {
                    Toast.makeText(this, "Could not save the file", Toast.LENGTH_LONG).show();
                }
            }
            pendingBytes = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }
}
JAVA_EOF

# Holds the camera photo of a receipt in the app's private cache so the camera app can write it.
cat > $A/app/src/main/java/uk/pocketbudget/app/ReceiptProvider.java <<'JAVA_EOF'
package uk.pocketbudget.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;

public class ReceiptProvider extends ContentProvider {
    static final String AUTH = "uk.pocketbudget.app.receipt";
    static File file(Context c) { return new File(c.getCacheDir(), "receipt.jpg"); }

    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return "image/jpeg"; }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        int m = mode.contains("w")
                ? ParcelFileDescriptor.MODE_READ_WRITE | ParcelFileDescriptor.MODE_CREATE | ParcelFileDescriptor.MODE_TRUNCATE
                : ParcelFileDescriptor.MODE_READ_ONLY;
        return ParcelFileDescriptor.open(file(getContext()), m);
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        MatrixCursor c = new MatrixCursor(new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
        c.addRow(new Object[]{"receipt.jpg", file(getContext()).length()});
        return c;
    }

    @Override public Uri insert(Uri uri, ContentValues values) { return null; }
    @Override public int delete(Uri uri, String selection, String[] args) { return 0; }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { return 0; }
}
JAVA_EOF

cd $A
gradle --no-daemon assembleRelease
cd ..
cp $A/app/build/outputs/apk/release/app-release.apk PocketBudget.apk
ls -la PocketBudget.apk
