# Mobile Setup — Android

Install Threebot as a Chrome WebAPK on Android for native app-drawer integration, rich push notifications with Bot avatars, camera/photo/file attachments, and direct Android Share Sheet support. A native Android app is also in early beta for testers (see [Section 6](#6-native-android-app-beta)). For everyday use, start with the WebAPK below.

New to using T3 Code from your phone? Start with [Use T3 Code from your phone](phone-access.md) for the short version and how to pick a link.

## Prerequisites

- **Android** with **Google Chrome** (recommended for full WebAPK install, Web Push, and Share Target support).
- **HTTPS address** for your Threebot gateway: Tailscale (`https://<host>.<tailnet>.ts.net`), Cloudflare Access (`https://bot.example.com`), or a Cloudflare Quick Tunnel (`https://*.trycloudflare.com`).

## 1. Install as a Chrome WebAPK

1. Open your HTTPS Threebot URL in **Google Chrome** on Android and sign in.
2. Wait for the **Install app** prompt, or tap the **⋮ menu → Add to Home screen → Install** (choose **Install**, not "Create shortcut").
3. Chrome builds and installs a native **WebAPK** package. Threebot now appears in your app drawer, Android **Settings → Apps**, and the Android Share Sheet, and runs full-screen (`display: standalone`) with no browser address bar.
4. When your Threebot gateway updates, the verified service worker (`sw.js`) downloads only changed chunks, verifies their SHA-256 hashes, and refreshes the app shell automatically.

> Using Tailscale or a custom Cloudflare Access domain gives you a stable URL so your WebAPK install, push subscription, and Share Target stay linked across gateway restarts.

## 2. Push Notifications on Android

1. Open the installed Threebot app and go to **Settings → Notifications**.
2. Turn **Push notifications** on and tap **Allow** on the Android notification permission prompt.
3. Tap **Send test notification** to verify immediate delivery and inspect any error details directly in the pane.

### Android Notification Features

- **Bot faces & status-bar badges:** Notifications show the specific Bot's face (uploaded photo or rendered avatar) and a clean monochrome silhouette badge in Android's status bar. Threebot's service worker caches these as `data:` URLs (with compact fallbacks embedded in the push payload) so images still appear reliably when your phone is offline or behind Cloudflare Access.
- **Smart coalescing:** Repeated completions from the same Bot update one notification instead of flooding your shade. Routine completions use per-routine tags (`routine:<taskId>`), and approval/question requests use per-conversation tags (`waiting:<slug>:<threadId>`) with RFC 8030 `Topic` headers so waiting requests are never overwritten by normal completions.
- **Cross-device auto-dismiss:** When you answer an approval, question, or secret card on your desktop, Threebot sends a `resolved` push with the same tag so the stale Android notification clears automatically.
- **Background reliability:** If alerts arrive late while your phone is locked, open Android **Settings → Apps → Threebot** (and **Chrome**) → **Battery → Unrestricted**, and make sure **Mobile data & Wi-Fi → Background data** is enabled.

## 3. File, Photo & Camera Attachment Picker

Tap **`+`** in any Bot or Room composer to attach content:

- **Camera:** Capture a new photo directly into the composer (useful for whiteboards, receipts, or hardware debugging).
- **Photos / Media:** Pick one or multiple screenshots, photos, or videos from your gallery.
- **Files:** Attach PDFs, Office documents, JSON/CSV exports, logs, ZIPs, or text files from Android's document picker or cloud storage providers.
- **Voice dictation & audio:** Tap the microphone button in the composer to dictate or send audio notes (grant microphone permission when prompted).

Attachments upload through T3 Code's signed upload URLs (`attachments.createUploadUrl`). Room messages support up to **10 files and 25 MB** total per message so every addressed Bot receives its own copy.

## 4. Android Share Target ("Share to a Bot")

Threebot's `manifest.webmanifest` registers a native Web Share Target (`POST /share-target`, `multipart/form-data`). Once installed as a Chrome WebAPK, **Threebot appears automatically in Android's Share Sheet**.

1. From Chrome, Photos, Files, YouTube, Gmail, or any other Android app, tap **Share**.
2. Select **Threebot** from the share targets.
3. Threebot's service worker caches the shared payload (title, text, URL, and up to **10 files, up to 100 MB per file**) locally in the Cache API and opens `/?share=<id>`.
4. Choose which **Bot** (or Room) should receive the share, optionally add instructions, and tap **Send**.

Supported shared file types include images, videos, audio, plain text, PDFs, JSON, ZIP archives, and Word/Excel/PowerPoint documents.

## 5. Remote Access & Phone OAuth on Android

- **Tailscale (`*.ts.net`):** Install the Tailscale Android app, sign in to your tailnet, and enable the VPN toggle. Open `https://<machine>.<tailnet>.ts.net` (or your `svc:threebot` failover address) in Chrome and install the WebAPK. Tailscale Serve identifies you by your tailnet account; if you set a Threebot password, you also sign in with it on each device.
- **Cloudflare Access:** Sign in with Google inside Chrome or the WebAPK. Set a long session duration (e.g., 1 month) in Cloudflare Zero Trust to avoid frequent re-authentication.
- **MCP OAuth PKCE on Android:** When signing in to an OAuth MCP server (Claude/Codex) from Android, approving in Chrome redirects to `http://127.0.0.1:<port>/...` and shows **This site can't be reached** (expected, since the callback server lives on your T3 Code host). Copy the full failed URL from Chrome's address bar, switch back to Threebot's sign-in dialog, paste it, and submit to finish the PKCE exchange securely on the host.

## 6. Native Android App (Beta)

The beta app opens your Threebot gateway in its own window, with the same Bots and web app you use in Chrome plus a few native touches. It needs Android 8.0 or newer. Most people should stay with the Chrome WebAPK from Section 1 and try the beta only to help test it.

> **Beta status:** There is no Google Play release and no ready-to-install public APK. You can install a debug build from CI or build the app yourself. Release builds come out unsigned, and Android will not install them until a maintainer signs them.

### What the Native App Covers

- **Connect once.** Enter your gateway address. The app checks that it is a Threebot gateway before saving it and accepts only `https://` addresses. If the gateway is offline or Tailscale is off, tap **Use this address anyway**.
- **Switch Bots.** Tap or swipe the slim handle on the right edge to open the Bot list. It uses your existing sign-in. Your main and pinned Bots come first, and search also finds hidden Bots. Long-press a Bot to share its link.
- **Menu.** The **⋮** menu in the Bot list has **Share link**, **Reload**, **Open in browser**, **Notifications**, **Change server** and **Forget server**. Forget server signs the app out and removes the saved address. Your Bots stay on the gateway.
- **App links.** `threebot://open` opens your gateway and `threebot://open?bot=<slug>` opens a Bot's chat. A link never switches you to a different gateway.
- **Share text from other apps.** Share text or a link to **Threebot**, confirm the gateway, then pick a Bot in the usual share dialog. Nothing is sent until you tap **Send**. If the hand-off fails, the app offers **Copy text**.
- **Attachments, voice and downloads.** **`+`** opens Android's file picker and camera, and photos taken this way stay out of your gallery. Voice input asks for microphone access the first time. Downloads from your gateway go to Android's Downloads.
- **Stays inside Threebot.** Only your gateway and its sign-in pages open in the app. Other links open in their usual Android apps, and pages with an untrusted certificate are not loaded. The app reloads by itself when you are back online.

### What the Chrome WebAPK Still Covers (and Fallback)

Keep the Chrome WebAPK installed next to the beta app. Both use the same gateway and Bots, and the WebAPK still handles the following.

- **Push notifications.** The beta app cannot receive background notifications. **⋮ → Notifications** explains this and opens Chrome.
- **Sharing photos, videos and files.** The beta app accepts shared text and links only. Use the WebAPK share target from [Section 4](#4-android-share-target-share-to-a-bot) for files.
- **Files created in the page.** Some files the web app builds on the fly cannot be saved from the beta app, which asks you to open Threebot in your browser instead.
- **Google sign-in.** Google and some other providers block sign-in inside apps like this one, for example behind Cloudflare Access. Use Tailscale, a Cloudflare Access one-time PIN or GitHub login, or switch to Chrome.
- **Quick switch.** Tap **⋮ → Open in browser**, or **Open in browser** on the connection error screen, to open the same page in Chrome.

### Build, Test, and Install from Source

#### Install a Debug Build from CI

1. Open the [Mobile workflow](https://github.com/swk-tools/threebot/actions/workflows/mobile.yml) and pick a recent successful run. Downloading requires a GitHub sign-in, and files are kept for 14 days.
2. Download the `android-debug-apk` artifact and unzip it to get `Threebot-debug.apk`.
3. Open the APK on your phone. When Android asks, allow **Install unknown apps** for the app you opened it from.
4. Open **Threebot Dev** and enter your gateway's `https://` address.

The debug build installs as **Threebot Dev**, separate from any other Threebot app. It is meant for testing and lets a connected computer inspect its pages. If Android refuses to install a newer debug build over an older one, uninstall Threebot Dev first.

The same run also has an `android-release-unsigned-apk` artifact containing `Threebot-release-unsigned.apk`. Android will not install it unsigned.

#### Build Locally

You need JDK 21, Android SDK 36 (`platforms;android-36`, `build-tools;36.0.0`, `platform-tools`) and Gradle 9.4.1. Run these from `mobile/android/`.

```sh
# Rule tests on the plain JDK (no device or network needed)
gradle coreTest

# Debug APK, unsigned Release APK and Android Lint
gradle assembleDebug assembleRelease lintDebug
```

- **Debug APK** at `build/outputs/apk/debug/Threebot-debug.apk`. Install it on a USB-connected phone or an emulator with `adb install -r build/outputs/apk/debug/Threebot-debug.apk`. Debug builds also accept `http://127.0.0.1`, so after `adb reverse tcp:3780 tcp:3780` the app can reach a gateway running on your computer at `http://127.0.0.1:3780`.
- **Unsigned Release APK** at `build/outputs/apk/release/Threebot-release-unsigned.apk`. It accepts only `https://` gateways and has to be signed before Android will install it.
