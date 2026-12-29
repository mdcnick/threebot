# Threebot for iPhone

A small SwiftUI app that opens your Threebot gateway's web app in a `WKWebView`. It uses the same
gateway, Bots and frontend as the browser. Native parts are kept to what the web view can't do well:

- **Connect to Threebot** — On your computer (macOS, Windows, or Linux), open **Get Threebot for
  mobile** in the account menu (enable Tailscale or a Cloudflare link in **Settings → Remote
  access** if no QR code appears), or **Threebot → Pair iPhone** in the Mac app, then tap
  **Scan QR Code** in the iPhone app. Compare the address and, for local Wi-Fi, the certificate
  code on both devices. **Find Nearby Computers** lists bundled Mac hosts advertising
  **Threebot → Pair iPhone → Local Wi-Fi** over Bonjour on the same network. Sign in if prompted.
  The QR contains an address and, for local Wi-Fi, a certificate fingerprint. It cannot grant
  access on its own. For local Wi-Fi pairing with the Mac host app, see
  [the Mac guide](../../macos/README.md).
- **Saved servers** — Use **Change Server** to switch between up to 16 addresses. Swipe a row
  to remove it from this list. Sign out of the web app first if you want to end its session.
- **Setup**: the gateway address is checked (`GET /api/session`) and saved. Only `https://` is accepted,
  except loopback `http://` (`127.0.0.1`, `localhost`, `::1`) in Debug builds for the Simulator.
  A pasted Threebot link is reduced to its origin. **Change Server** in Settings switches gateways;
  Cancel returns to the page as it was.
- **Bot switcher**: a slim handle on the right edge (tap it or swipe it in) opens a sheet listing the
  gateway's Bots from `GET /api/bots`. The request is signed in with the page's own cookies, so there's
  no second sign-in. The list shows the main Bot first, then pinned Bots, then the rest; hidden Bots
  show up only in search. Tapping a Bot opens `/?bot=<encoded slug>`.
- **Share**: the sheet shares or copies the open Bot's link (`/?bot=<slug>`). Any row's context menu
  does the same for that Bot.
- **App links**: `threebot://open?bot=<slug>` opens that Bot on the saved gateway, and `threebot://open`
  opens the start page. Use them from Shortcuts or other apps.
- **Notifications**: native APNs push when the gateway has an APNs key (see
  [Push notifications](#push-notifications)). Otherwise Settings points to the Home Screen web app.

Version 0.1.68, default bundle ID `dev.threebot.mobile` (set your own in `Config/Local.xcconfig`),
iPhone, iOS 17 or later.

## Layout

```
mobile/ios/
  project.yml              XcodeGen spec (Threebot.xcodeproj is generated, not checked in)
  Config/
    Threebot.xcconfig      bundle ID and team defaults; includes the git-ignored Local.xcconfig
    Local.xcconfig.example your own bundle ID and team, for signing and push
  Threebot/                the app target
    Info.plist             permissions, ATS, threebot:// scheme, background push, APNs environment
    Threebot.entitlements  aps-environment (development in Debug, production in Release)
    Assets.xcassets        app icon (web/public/icon-maskable-512.png, flattened to 1024px)
    Sources/
      ThreebotApp.swift    app entry, AppModel (saved gateway, app links, sign out), RootView
      AppDelegate.swift    APNs token, background push, notification foreground and tap callbacks
      PushController.swift registration with the gateway, presence, test notification, deep links
      WebController.swift  the WKWebView and every WebKit delegate decision
      ShellView.swift      edge-to-edge page, panel handle, failure screen
      ControlPanel.swift   Bot switcher, share, settings (notification status, sign out)
      BotSwitcher.swift    the Bot list and avatars, using the page's cookies
      SetupView.swift      address entry and check
      DocumentView.swift   gateway files in a sheet; share sheet for downloads
  ThreebotNotificationService/  the Notification Service extension: each Bot's avatar on its notices
  ThreebotCore/            Swift package, Foundation only: all the rules, unit tested
    Sources/ThreebotCore/
      GatewayOrigin.swift  address parsing and validation, origin matching
      BotLink.swift        /?bot= links, current Bot, threebot:// links
      BotDirectory.swift   GET /api/bots contract, order, search
      WebPolicy.swift      what loads in the app, what leaves it, camera/mic, dialogs
      ScriptDialog.swift   a page dialog's answer, given exactly once
      GatewayCookies.swift the Cookie header the page would send
      GatewayClient.swift  /api/session, /api/bots, avatars, /api/push/apns/* (no cookies kept, no redirects followed)
      PushNotifications.swift  token hex, APNs environment, notification links, on-screen view, push status
      OriginStore.swift    saved gateway (re-validated on load), theme tone
    Tests/ThreebotCoreTests/
```

The app target only adapts WebKit and SwiftUI to `ThreebotCore`. Each decision about a URL, an origin
or the Bot list lives in the package, where `swift test` covers it without a simulator.

## Build and test (macOS)

Requirements: Xcode 16 or later with an iOS 17+ Simulator runtime, and
[XcodeGen](https://github.com/yonaskolb/XcodeGen) 2.38 or later (`brew install xcodegen`).
Run these from `mobile/ios`:

```sh
# 1. Rules and contract tests on the Mac itself (no simulator needed)
swift test --package-path ThreebotCore

# 2. The same tests on an iOS Simulator
(cd ThreebotCore && xcodebuild test -scheme ThreebotCore \
  -destination 'platform=iOS Simulator,name=iPhone 16,OS=latest' \
  -derivedDataPath ../build/core)

# 3. Generate the project and build the app for the Simulator, Debug and Release, unsigned
xcodegen generate
xcodebuild build -project Threebot.xcodeproj -scheme Threebot -configuration Debug \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build CODE_SIGNING_ALLOWED=NO
xcodebuild build -project Threebot.xcodeproj -scheme Threebot -configuration Release \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build CODE_SIGNING_ALLOWED=NO
```

If `iPhone 16` isn't installed, choose a device from `xcrun simctl list devices available`.

To run it, start the gateway on the Mac (`npm start` at the repository root, or `threebot up`), then:

```sh
xcrun simctl boot "iPhone 16" 2>/dev/null; open -a Simulator
xcrun simctl install booted build/Build/Products/Debug-iphonesimulator/Threebot.app
xcrun simctl launch booted dev.threebot.mobile
# Enter http://127.0.0.1:3780 (Debug builds only). Then try an app link:
xcrun simctl openurl booted "threebot://open?bot=<slug>"
```

You can also open `Threebot.xcodeproj` in Xcode and press Run. To run on an iPhone, pick your team under
Signing & Capabilities. The phone needs a gateway reachable over https, such as its Tailscale or
Cloudflare address. Debug builds enable Safari's Web Inspector for the page (Develop menu).

## How the page is handled

- **Chrome and insets**: no native bar. The web view is full screen and the page pads itself with
  `env(safe-area-inset-*)` (it uses `viewport-fit=cover`). The scroll view's automatic insets are off so
  the padding isn't doubled. The status bar and the native sheets follow the page's `theme-color`, so a
  dark Threebot theme gets light status-bar text even when the phone is in light mode.
- **Back and swipes**: WebKit's own back/forward swipe is off, because the page has its own left-edge
  back swipe and forward swipe (`web/src/lib/useEdgeSwipe.ts`). The panel handle sits on the right edge,
  away from it, and hides while the keyboard is up.
- **Attachment pickers only**: the page gets no injected script and one narrow bridge, the
  `threebotAttachmentPicker` script message handler (plus `threebotPhotoPicker` for older web
  bundles). It answers only the trusted gateway main frame, and only opens Apple's Photo Library,
  Camera or Files picker and returns what the person picked (`PhotoPickerBridge.swift`). Picks are
  capped at 10 items, 25 MB each and 25 MB in total (the room message cap in `server/rooms.mts`).
  Files are opened in place and refused from their size before any bytes are read; an item that
  has not loaded after 30 seconds (a stalled iCloud download) is cancelled and reported as failed,
  and a request still open when the page navigates or the web view is replaced is cancelled. A
  denied camera answers `camera_denied` instead of opening the capture screen. Apart from that,
  the app only reads the page's URL, theme colour and cookies (for its own gateway requests), and
  loads gateway URLs into it.
- **Navigation**: gateway pages load in the app. Cloudflare Access sign-in pages load in it too, and
  so do the identity provider's https pages it hands off to, until the page is back on the gateway.
  That way the session cookie lands in the app. If the site opens the app page (`/?bot=...`) in a new
  window, it loads in the main view. Any other gateway URL it opens in a new window (`/t3/...`,
  `/api/file-snapshots/...`, docs) opens in a sheet, so the app page is never replaced by a file with
  no way back. A file the sheet can't show goes to the share sheet. Other `http(s)`, `mailto:`,
  `tel:` and `sms:` links go to iOS (Safari, Mail, Phone), and only on a tap or a new window. A script or
  redirect that tries to send the whole page elsewhere is stopped. `javascript:`, `file:`, top-level
  `data:` and unknown schemes never load. A main-frame response that ends up off the gateway is refused.
- **Camera and microphone**: only the gateway's own top-level page may ask. The microphone (voice input,
  voice chat) is granted after iOS's one-time prompt. The camera is asked about each time. Frames inside
  the page and other sites are refused. Browser voice input (`SpeechRecognition`) also needs iOS's
  speech recognition prompt, so `NSSpeechRecognitionUsageDescription` is in Info.plist.
- **Files**: `<input type="file">` uses iOS's picker (Photo Library, Take Photo, Choose File).
  Downloads, including attachments and files the page builds (`blob:`), go to the share sheet: Save to
  Files, Save Image, AirDrop and other apps.
- **Clipboard and media**: the page's copy buttons use the web clipboard API. Inline playback is on,
  and audio plays without a second tap, so voice replies play right away.
- **Dialogs**: `alert`, `confirm` and `prompt` (used by Memory's Forget and new sidebar sections) show
  as iOS alerts, but only for the gateway's top-level page.
- **Keyboard**: WebKit keeps the focused field visible and reports the keyboard to the page through
  `visualViewport`. The web view is not resized under the keyboard, so the page's own layout handles it,
  as it does in Safari.
- **Failures**: if the gateway can't be reached, a native screen offers Try Again and Change Server. If
  iOS ends the page's process under memory pressure, the page reloads by itself. During setup,
  an address that can't be reached right now (offline, Tailscale off) can still be saved with **Use
  This Address Anyway**. An address that answers but isn't Threebot can't.

## Push notifications

iOS doesn't give `WKWebView` apps the Web Push API, so the app uses APNs. The gateway sends to Apple
itself (`server/apns.mts`: `node:http2` and an ES256 provider token, no dependency) when its
environment has `APNS_KEY_FILE`, `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_BUNDLE_ID`. Without them,
nothing changes on the gateway and Settings › Notifications offers the Home Screen web app instead.

How the app takes part:

1. After the page loads, the app asks `GET /api/push?apnsToken=<token>&apnsOriginHash=<key>` whether
   the gateway can send (`apnsConfigured`) and whether it holds this iPhone under this address
   (`apnsRegistered`; a record without the address reads as not registered, so the app registers
   again and the record gains it). Only for a gateway that can send does it ask iOS for permission,
   once.
2. With permission it registers for remote notifications and posts the token to
   `POST /api/push/apns/register` (`{ token, environment, bundleId, originHash }`). The app keeps the
   token each gateway accepted, so it can unregister before iOS hands the token over again. Every request carries the
   page's own cookies (`GatewayCookies`), so Cloudflare Access, Tailscale and password sign-in work
   with no extra credential. After a sign-in, the next page load registers again.
3. While in front, it reports what the page shows to `POST /api/push/apns/presence` every 15 seconds,
   so the gateway holds back a push about it. A notice that still arrives for the open conversation
   stays quiet (`willPresent`).
4. A tap opens the notification's `url` (checked to be a gateway path) or the route its `bot`, `room`
   and `thread` name. A push compacted to fit 4 KB carries no `url`, so the tap rebuilds the Bot or
   room route. A silent "resolved" push removes the delivered notice with the same `tag` that the
   gateway sent before it, comparing the two pushes' `sentAt` (the gateway's clock, so a phone clock
   that is off doesn't matter). A tap or a resolution acts only when its `originHash` is the open
   gateway's.
5. **Change Server…** calls `POST /api/push/apns/unregister` on the old gateway (a registration in
   flight is stopped before it registers, and cancelled after 20 seconds) and clears its delivered
   notices. Cancelling Change Server meanwhile keeps the old gateway, and the app registers with it
   again. **Sign Out** runs in this order: it unregisters with that gateway's cookies, pauses Bot
   list and avatar refreshes (results of fetches already in flight are dropped, not cached),
   removes its cookies and site storage (the web app's offline copy), clears the cached Bot avatars,
   the Bot list and delivered notices, then lets refreshes run again and reloads. Until it finishes,
   Change Server, Turn On Notifications and Send Test Notification are disabled and the panel stays
   open. If the gateway can't be reached, Sign Out says so and asks before going ahead. A
   gateway from before native push (no `apnsConfigured`, `404` from unregister) never held this
   iPhone, so leaving it goes ahead without that warning.
   After a sign-out the app doesn't register with that gateway again until Settings › Turn On
   Notifications, even when the page comes back signed in (Tailscale). Signing out inside the page
   can't tell the app, so the gateway keeps the token until it is unregistered or Apple reports it
   gone.

**Send Test Notification** calls `POST /api/push/apns/test` for this iPhone only and shows Apple's
reason when nothing was sent (for example `DeviceTokenNotForTopic` when the bundle IDs differ).

### Signing for push

1. In the Apple Developer account, create an App ID with Push Notifications, and an APNs key
   (Keys › +, Apple Push Notifications service). Download the `.p8` once.
2. `cp Config/Local.xcconfig.example Config/Local.xcconfig` and set `THREEBOT_BUNDLE_ID` to that App
   ID and `THREEBOT_DEVELOPMENT_TEAM` to your team. `Local.xcconfig` is git-ignored.
3. Set up the Notification Service extension, which puts each Bot's avatar on its notices. The app
   target signs as `<app-bundle-id>` and the extension as `<app-bundle-id>.NotificationService`
   (project.yml derives both from `THREEBOT_BUNDLE_ID`). In the developer account:
   - an App Group `group.<app-bundle-id>`, enabled on both App IDs (both entitlements files name it;
     the app writes avatars there and the extension reads them);
   - Push Notifications and Communication Notifications on the app's App ID (`aps-environment` and
     `com.apple.developer.usernotifications.communication` in `Threebot.entitlements`);
   - a second App ID `<app-bundle-id>.NotificationService` for the extension, with the same App
     Group.

   With automatic signing Xcode registers these for your team; with manual signing, create them and
   a provisioning profile for each target first.
4. On the gateway, set the four `APNS_*` values to the key, its ID, the team and the same bundle ID.
5. `xcodegen generate`, then run on an iPhone from Xcode. Debug builds use the APNs sandbox
   (`aps-environment` `development`); Release and archive builds use production. The app reads the
   value its provisioning profile grants (`embedded.mobileprovision`), so a Release build signed
   with a development profile still registers as sandbox; without a profile (the Simulator) it
   follows the build configuration.

## Limitations

- The [Mobile workflow](../../.github/workflows/mobile.yml) runs the core tests and builds for
  the iOS Simulator. To install on an iPhone, select your signing team in Xcode.
- Native push needs your own Apple Developer team, App ID and APNs key (see above). No widgets, no
  Home Screen quick actions, no share extension.
- Universal links aren't possible for self-hosted gateways (each has its own domain). Use
  `threebot://open?bot=<slug>` instead.
- Sign-in pages that block embedded browsers, such as Google's OAuth, fail inside the app. Cloudflare
  Access with a one-time PIN, GitHub or most enterprise providers work.
- OAuth popups from Connect Apps open in Safari, so the provider's callback runs
  there. If a connection needs the app's session at the callback, finish it in Safari or the Home Screen
  web app.
- Switching Bots from the native sheet reloads the page at `/?bot=<slug>`, the web app's launch route.
  It does not use in-page navigation.
- `NSAllowsLocalNetworking` is in the shared Info.plist. Release builds still refuse `http://` in code
  (`GatewayOrigin.parse`), and a saved Debug loopback address is dropped when a Release build starts.
- This preview has no App Store or TestFlight release.
