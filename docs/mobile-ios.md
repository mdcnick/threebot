# Mobile Setup — iOS

Install Threebot on your iPhone or iPad as a Home Screen PWA with iOS 16.4+ Web Push notifications, secure remote access over Tailscale or Cloudflare Access, phone MCP OAuth sign-in, and share workflows. A native iPhone app is also in early beta for testers with a Mac (see [Section 7](#7-native-iphone-app-beta)). For everyday use, start with the Home Screen web app below.

New to using T3 Code from your phone? Start with [Use T3 Code from your phone](phone-access.md) for the short version and how to pick a link.

## Prerequisites

- **iOS or iPadOS 16.4 or newer** (required by Apple for Home Screen Web Push).
- **HTTPS address** for your Threebot gateway: Tailscale (`https://<host>.<tailnet>.ts.net`), Cloudflare Access on your own domain (`https://bot.example.com`), or a Cloudflare Quick Tunnel (`https://*.trycloudflare.com`). Plain `http://` links cannot register Web Push on iOS.
- **Safari** for the Home Screen installation step. Third-party browsers on iOS (Chrome, Firefox, Arc) cannot install Web Push-enabled PWAs.

## 1. Install Threebot via Safari Add to Home Screen

1. Open your HTTPS Threebot URL in **Safari** and sign in (via Tailscale, Google/Cloudflare Access, or your Threebot password).
2. Tap the **Share** button (the square with an upward arrow in Safari's bottom toolbar).
3. Scroll down and tap **Add to Home Screen**.
4. Confirm the name (`Threebot`) and tap **Add**.
5. Close Safari and open Threebot **from the new Home Screen icon**.

> Always use the Home Screen icon rather than a Safari tab. iOS runs it full-screen (`display: standalone`) and unlocks Web Push notifications and persistent app sessions only inside an installed Home Screen web app.

## 2. Enable iOS 16.4+ Web Push Notifications

1. Open Threebot from your **Home Screen icon**.
2. Go to **Settings → Notifications** and turn **Push notifications** on (or send a message to a Bot to trigger the prompt).
3. Tap **Allow** on the iOS system notification dialog.
4. Tap **Send test notification** in **Settings → Notifications** to confirm end-to-end delivery. The pane displays your current permission state, active subscription, device count, and any exact failure reason if delivery fails.

### iOS Push Behavior & Requirements

- **HTTPS and non-localhost VAPID contact:** Apple's push service (`web.push.apple.com`) rejects pushes signed with a `localhost` VAPID contact. Threebot signs pushes with `VAPID_SUBJECT` when configured, falling back to `APP_URL`, then the HTTPS origin you subscribed from, then `https://threebot.dev`. To name your own contact, for example behind a reverse proxy, set `APP_URL=https://<your-host>` or `VAPID_SUBJECT=mailto:you@example.com` in `~/.threebot/.env` and restart.
- **Presence-based suppression (no silent drops):** Safari revokes a push subscription after three pushes that fail to show a visible notification. Threebot's service worker always displays every push it receives, and the gateway suppresses pushes for the conversation currently open on your phone using active presence heartbeats (`POST /api/push/presence`).
- **Notification stacking & deep links:** iOS does not coalesce notifications with the same tag the way Android does, so multiple alerts stack in Notification Center. Tapping any notification opens the exact Bot, Room, routine thread, or pending approval/question card.
- **Per-Bot & per-routine controls:** Mute noisy Bots individually in **Bot Details → Notifications**. Own-thread routines start silent by default; opt in per routine under **Bot Details → Routines**.
- **iOS system settings:** Verify **iOS Settings → Notifications → Threebot** has **Allow Notifications**, **Lock Screen**, and **Banners** enabled, and allow Threebot through Focus modes if you want alerts during work or sleep hours.

## 3. Remote Access Sign-In on iPhone & iPad

### Tailscale (`*.ts.net`) — Recommended

1. Enable **Tailscale** in **Settings → Remote access** on the machine running Threebot (requires [HTTPS certificates](https://login.tailscale.com/admin/dns) enabled in your tailnet).
2. Install the **Tailscale** app from the iOS App Store, sign in to the same tailnet, and turn the VPN toggle on.
3. Open `https://<machine>.<tailnet>.ts.net` (or your shared failover URL `https://threebot.<tailnet>.ts.net` if you host `svc:threebot`) in Safari and add it to your Home Screen.
4. Tailscale Serve identifies you by your tailnet account. If you set a Threebot password, you also sign in with it on each device.

### Cloudflare Access (Custom Domain + Google Sign-In)

1. Configure your custom domain following the [Cloudflare Access guide](cloudflare-access.md).
2. Open `https://bot.example.com` in Safari, complete Google sign-in, and add it to your Home Screen.
3. Launch from the Home Screen icon; Google sign-in runs inside the app the first time and persists until your Cloudflare Access session expires. Set **Session Duration** to 1 month in Cloudflare Zero Trust so you aren't asked to sign in every day.

### Cloudflare Quick Tunnel (`trycloudflare.com`)

- Works without a Cloudflare account after setting a Threebot password.
- Because quick-tunnel hostnames change every time Threebot restarts, the browser treats each restart as a new origin (requiring re-adding to the Home Screen and re-subscribing to push). Use Tailscale or a named Cloudflare Tunnel for permanent daily phone use.

## 4. Phone OAuth PKCE Flow (MCP Server Sign-In)

When a Claude or Codex Bot connects to an OAuth-protected MCP server, the agent starts an OAuth 2.0 + PKCE flow bound to a `http://127.0.0.1:<port>/...` callback on the computer running T3 Code. On an iPhone or iPad, that localhost callback cannot reach your host computer directly:

1. Tap **Sign in** on the MCP sign-in notice in chat or in **Settings → Apps**.
2. Approve the sign-in in the browser window that opens.
3. After approval, the browser redirects to `http://127.0.0.1:...` and shows **"Safari cannot open the page because it could not connect to the server"** — this is expected.
4. Tap the address bar, copy the **entire failed callback URL** (including `?code=...&state=...`).
5. Return to Threebot's MCP sign-in dialog, paste the URL into the callback field, and submit.

Threebot passes the callback URL to T3 Code (`provider.mcpSignIn.complete`), which finishes the PKCE token exchange locally on the host machine without ever exposing codes or tokens in chat history.

## 5. PWA Share Target on iOS

Threebot registers a Web Share Target at `/share-target` (accepting `title`, `text`, `url`, and up to 10 files / 100 MB each) that opens the **Share to a Bot** picker at `/?share=<id>`.

Because iOS Safari does not yet add `manifest.webmanifest` `share_target` entries directly to the native iOS Share Sheet, you have two easy ways to share from other apps on iPhone/iPad:

- **Apple Shortcuts (one-time 30-second setup):**
  1. Open the **Shortcuts** app and tap **+** to create a new Shortcut named **Send to Threebot**.
  2. Enable **Show in Share Sheet** (accept URLs and Text).
  3. Add **URL Encode** for the Shortcut Input, then add **Open URLs** pointing to:
     `https://<your-threebot-host>/share-target?text=<URL Encoded Input>`
  4. Now tap **Share → Send to Threebot** in Safari, X, Mail, or Notes to open the Share-to-Bot chooser straight inside Threebot.
- **Direct composer attachments:** Tap **`+`** in any Bot or Room composer to attach Photos, Videos, Camera captures, or files from iCloud Drive / On My iPhone.

## 6. Mobile Navigation Tips

- **Left-edge swipe:** Swipe right from the left edge of a chat to return to your Bot and Room list.
- **Swipe to reply:** Swipe a message bubble to quote-reply cleanly on small screens.
- **Work** shows the number of requests that need you. Tap it in the sidebar to approve tool calls, answer questions or handle secret requests across all Bots.
- **Memory & Instructions:** On phones, open a Bot's header to reach **Memory**, **Instructions**, **Skills**, and **Routines** from the details sheet.

## 7. Native iPhone App (Beta)

The beta app opens your Threebot gateway in its own window, with the same Bots and web app you use in Safari plus a few native touches. It runs on iPhone with iOS 17 or newer. Most people should stay with the Home Screen web app from Section 1 and try the beta only to help test it.

> **Beta status:** There is no App Store or TestFlight release. CI builds the app for the iOS Simulator on a Mac, not for iPhone hardware. To run it on your own iPhone, build it in Xcode with your own Apple Developer team.

### What the Native App Covers

- **Connect once.** Connect to Threebot on your computer (macOS, Windows, or Linux) by tapping **Scan QR Code** and scanning the code from **Get Threebot for mobile** in the account menu (enable Tailscale or a Cloudflare link in **Settings → Remote access** first if no QR code appears; Mac app users can also use **Threebot → Pair iPhone**), or by entering your `https://` gateway address manually. When hosting with the bundled Mac app on the same Wi-Fi, **Find Nearby Computers** also discovers hosts advertising **Threebot → Pair iPhone → Local Wi-Fi** over Bonjour. The app checks that it is a Threebot gateway before saving it. If the gateway is offline or Tailscale is off, tap **Use This Address Anyway** if offered (available for standard HTTPS addresses without a Local Wi-Fi certificate pin). **Change Server…** in Settings switches between saved gateways.
- **Switch Bots.** Tap or swipe the slim handle on the right edge to open the Bot list. It uses your existing sign-in. Your main and pinned Bots come first, and search also finds hidden Bots. Share or copy a Bot's link from the list, or touch and hold its row.
- **App links.** `threebot://open` opens your gateway and `threebot://open?bot=<slug>` opens a Bot's chat, which is handy in Apple Shortcuts.
- **Files and media.** **`+`** uses the iOS photo, camera and file pickers. Downloads open the iOS share sheet so you can Save to Files, Save Image or AirDrop. Original files open in a viewer inside the app. Voice input asks for microphone access once, and the camera asks each time.
- **Notifications.** When the gateway has an APNs key (see [Native push notifications](#native-push-notifications)), the app asks once for permission and gets notified when a Bot finishes or needs you. Tapping a notification opens that conversation. **Settings → Notifications** shows the permission, whether the server is set up and whether this iPhone is registered, and has **Send Test Notification**. **Sign Out** and **Change Server…** stop that gateway's notifications on the iPhone.
- **Stays inside Threebot.** Only your gateway and its sign-in pages open in the app. Other links open in Safari, Mail or Phone. If iOS closes the page to free memory, it reloads by itself.

### What the Home Screen PWA Still Covers (and Fallback)

Keep the Home Screen web app installed next to the beta app. Both use the same gateway and Bots, and the web app still handles the following.

- **Push notifications without an APNs key.** iOS doesn't allow web notifications inside apps like this one. If the gateway has no APNs key, **Settings → Notifications** in the app says so and has an **Open in Safari** button for the Home Screen web app.
- **iPad and sharing from other apps.** The beta is iPhone only and doesn't appear in the iOS Share Sheet. Use the Home Screen web app on iPad and the Shortcut from [Section 5](#5-pwa-share-target-on-ios) to share. Widgets and Home Screen quick actions aren't available either.
- **Google sign-in.** Google and some other providers block sign-in inside apps like this one, for example behind Cloudflare Access. Use Tailscale, a Cloudflare Access one-time PIN, GitHub or a compatible work login, or switch to Safari. Connect Apps sign-ins open in Safari. If one doesn't finish, complete it in Safari or the Home Screen web app.
- **Quick switch.** Open the right-edge handle, tap the gear icon, then **Open in Safari**.

### Native push notifications

The native app gets notifications through Apple Push Notification service (APNs). The gateway sends them itself over HTTP/2 with a token-signed (ES256) key, so no extra service or package is involved. It needs an Apple Developer account and four settings in `~/.threebot/.env`:

```sh
APNS_KEY_FILE=/path/to/AuthKey_ABC123DEFG.p8   # Keys → Apple Push Notifications service (APNs)
APNS_KEY_ID=ABC123DEFG                          # the key's 10-character ID
APNS_TEAM_ID=ABCDE12345                         # your team ID
APNS_BUNDLE_ID=com.example.threebot             # the app's bundle ID (THREEBOT_BUNDLE_ID below)
```

Restart the gateway. The log says `apns: sending to the iPhone app <bundle id>`. If a value is missing or the key doesn't load, the log says which, and the gateway keeps sending Web Push only. `GET /api/push` reports `apnsConfigured`.

Build the app with the same bundle ID and team: copy `mobile/ios/Config/Local.xcconfig.example` to `Local.xcconfig` (git-ignored) and set `THREEBOT_BUNDLE_ID` and `THREEBOT_DEVELOPMENT_TEAM`. Enable the Push Notifications capability for that App ID in the developer account. Debug builds are signed with `aps-environment` `development` and get sandbox tokens. Release builds use `production`. The app reads the value from its embedded provisioning profile (falling back to the build configuration when there is none, as in the Simulator), tells the gateway which one it has, and the gateway picks `api.sandbox.push.apple.com` or `api.push.apple.com` to match.

Notifications follow the same rules as Web Push: one per Bot for completions, one per conversation for waiting requests, nothing for what the iPhone has on screen, and secrets are masked. When a waiting request is answered elsewhere, the gateway sends a silent background push and the app removes that notice. iOS can delay those or skip them after the app is force-quit, so an answered notice may stay until you open the app. A token that Apple reports as `Unregistered` or `BadDeviceToken` is removed.

Each notification shows the Bot's own avatar, through iOS Communication Notifications and a small Notification Service extension (`ThreebotNotificationService`). The app keeps the gateway's Bot avatars in a shared App Group, and the extension falls back to a compact picture in the push itself. Each push names the gateway address the iPhone registered from, so a notice from another gateway never shows this one's avatars, and the app neither opens nor clears it. In a self-hosted build, set these up in the developer account for your `THREEBOT_BUNDLE_ID`:

- An App Group named `group.<bundle id>`, enabled on the app's App ID.
- The Communication Notifications capability on the app's App ID.
- A second App ID, `<bundle id>.NotificationService`, for the extension, with the same App Group.

With automatic signing, Xcode can register these for your team. With manual signing, add them and their provisioning profiles before you build.

### Build, Test, and Try on macOS

You need a Mac with Xcode 15.3 or newer (Xcode 16 recommended), an iOS 17+ Simulator runtime and [XcodeGen](https://github.com/yonaskolb/XcodeGen) 2.38 or newer (`brew install xcodegen`). Run these from `mobile/ios/`.

```sh
# Rule tests on the Mac (no Simulator needed)
swift test --package-path ThreebotCore

# Generate the Xcode project and build an unsigned Debug app for the Simulator
xcodegen generate
xcodebuild build -project Threebot.xcodeproj -scheme Threebot -configuration Debug \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build CODE_SIGNING_ALLOWED=NO
```

Debug builds also accept `http://127.0.0.1` and allow Safari's Web Inspector. For a Release build, use `-configuration Release`, which accepts only `https://` gateways.

#### Try the iOS Simulator Build

Use your local build at `build/Build/Products/Debug-iphonesimulator/Threebot.app`, or download one from CI.

1. Open the [Mobile workflow](https://github.com/swk-tools/threebot/actions/workflows/mobile.yml) and pick a recent successful run. Downloading requires a GitHub sign-in, and files are kept for 14 days.
2. Download the `ios-simulator-debug-app` artifact. Inside is `Threebot-<version>-ios-simulator-debug.zip`.
3. Unzip that file with `ditto -x -k <zip> .` to get `Threebot.app` with its permissions intact.

This build runs only in the Simulator on a Mac. It cannot be installed on an iPhone.

Start a gateway on your Mac (`npm start` or `threebot up`), or use any `https://` gateway, then install and launch the app.

```sh
xcrun simctl boot "iPhone 16" 2>/dev/null || true
open -a Simulator
xcrun simctl install booted build/Build/Products/Debug-iphonesimulator/Threebot.app
xcrun simctl launch booted dev.threebot.mobile
# Enter http://127.0.0.1:3780 in the app, then try an app link
xcrun simctl openurl booted "threebot://open?bot=<slug>"
```

For the CI build, replace the path with your unzipped `Threebot.app`. If `iPhone 16` isn't installed, pick a device from `xcrun simctl list devices available`.

#### Run on a Physical iPhone

1. Run `xcodegen generate` in `mobile/ios/` and open `Threebot.xcodeproj` in Xcode.
2. Select the `Threebot` target, open **Signing & Capabilities** and choose your Apple Developer team. With a personal team you may need to change the bundle identifier.
3. Connect your iPhone and press **Run**. On a real iPhone the app needs an `https://` gateway address, such as Tailscale or Cloudflare.
