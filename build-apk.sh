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
        versionCode 1
        versionName '1.0'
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
    </application>
</manifest>
XML_EOF

cat > $A/app/src/main/java/uk/pocketbudget/app/MainActivity.java <<'JAVA_EOF'
package uk.pocketbudget.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JsResult;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

public class MainActivity extends Activity {
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.parseColor("#070f11"));
        getWindow().setNavigationBarColor(Color.parseColor("#070f11"));
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#070f11"));
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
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
                Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                startActivityForResult(Intent.createChooser(i, "Choose a file"), 1);
                return true;
            }
        });
        web.loadUrl("https://louisuk-data.github.io/pocket-budget/");
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == 1 && fileCallback != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }
}
JAVA_EOF

cd $A
gradle --no-daemon assembleRelease
cd ..
cp $A/app/build/outputs/apk/release/app-release.apk PocketBudget.apk
ls -la PocketBudget.apk
