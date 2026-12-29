# Threebot for Mac

The universal Mac build runs on macOS 14 or newer. Copy Threebot to Applications
and open it. **Run on This Mac** uses the bundled Node runtime, gateway and web
app, and runs the existing T3 Code setup if needed. The first run may need an
internet connection. Sign into an AI provider in the first-run wizard.
**Connect to Server** uses an existing HTTPS gateway without starting a local
service. Change modes in **Threebot → Choose Server**.

A running local Threebot installation is reused automatically. The app keeps
your existing `~/.threebot` settings and Bots. Closing the window keeps the
host running in the menu bar. **Stop Hosting on This Mac** and Quit stop only
the gateway this app started. T3 Code has its own lifecycle. Use **Open at
Login** to start the app when signing into macOS. **Show Host Log** opens
the location of `~/.threebot/logs/mac-host.log`.

## Quick compose from the menu bar

Click the menu bar icon, or press Control-Shift-Space anywhere, to message a
Bot without opening the window. Right-click the icon for the menu, where
**Global Shortcut** changes or turns off the shortcut. It needs no Accessibility
permission.

Your Bots stand in the order of the sidebar: the main Bot, the pinned ones, then
the rest. The popover opens on the first pinned Bot (else the main Bot). Click
another one, press Command-1 to Command-9, or use Tab or, with nothing typed,
the left and right arrow keys. When they do not all fit, the unpinned Bots with
something new come before the quiet ones. A thought bubble means a Bot is
working, a dot a new reply, a mark that it needs you or failed, and closed eyes
that it is idle. Reduce Motion keeps them still, and Reduce Transparency swaps
the glass for solid backgrounds.

Type and press Return (Shift-Return adds a line). The message goes to the Bot's
main conversation, and its chat opens below so you see the reply as it is
written. **Recent chat**, a click on the chosen Bot, the down arrow or a swipe
down opens the chat as well; the up arrow, a swipe up or Escape closes it. Then
Escape or another swipe up closes the popover. Each Bot keeps its own draft. The arrow button in the top right corner
shows the Bot in the window. Use the window to attach files or to switch to
a backup model automatically when the current model runs out of usage.
Quick Compose sends with the current model.

Keep the popover open until the message has left the composer: closing it, or
being offline, sends nothing later. A message that did not go through stays in
the composer, and sending it again never delivers it twice. If the Bot moved to
another conversation or computer in between, the popover says so first and sends
nothing until you press Send again.

The icon's badge counts the Bots with a new reply or a question for you, as the
page's title does (`(3) Threebot`). A reply you read in the popover is read in
the window and on your other devices too. The page does not count the Bot open in
its own window; while the window is hidden, that Bot's notification counts
instead, so it needs notifications to be on.

The popover uses the signed-in Threebot page for Bot lists, chats and sends.
Its connection opens and closes with the popover. Statuses cover the Bots on
the chosen Bot's computer. The app reads the page's cookies to load avatars
and check whether the sign-in has changed. If a request is refused, Quick
Compose hides your drafts and checks the Bot list once more when it can
verify the same session. If the check fails because the server is offline,
reopen the popover to try again. Press Send again to retry the message.
Without a recognizable session, drafts survive normal popover openings
within the same page, but a page reload or sign-in refusal clears them.
Signing out, switching servers or stopping hosting clears the popover's Bots, drafts and chats.

## Pair an iPhone

1. On the Mac choose **Threebot → Pair iPhone**.
2. Choose a connection. Enable Tailscale or Cloudflare in **Settings → Remote
   access** first. With Tailscale, use the same private network on both devices.
   A temporary Cloudflare link changes on restart.
3. On the phone tap **Scan QR Code**, check the address and sign in if
   requested. Switch hosts in **Bots and settings → Settings → Change Server**.

**Local Wi-Fi** is available when the app owns the gateway. Set a Threebot
password in Remote access first. Only turn it on on a trusted network. It
opens a separate HTTPS listener on a private IPv4 interface on port 3788.
The Mac advertises its local address and certificate fingerprint with Bonjour.
Choose **Find Nearby Computers** or scan the code, compare the code shown on both
devices and enter your password on the phone. The QR contains no password.
Choose **Stop Local Wi-Fi Sharing** to disconnect local clients and stop
advertising. Enable it again after quitting, changing networks or renewing
the certificate. Keep the Mac awake while using it as a host.

## Build the standalone apps

Use a Mac with full Xcode 16 or newer, XcodeGen, Node.js 22.18+ and npm.
From the repository root run

```sh
./script/prepare_apple.sh
cd dist/Apple/macOS
bash distribute.sh --local
```

This stages both Xcode projects and produces a locally signed
`build/Threebot-local.dmg`. The app and its Node helper include both Intel and
Apple silicon binaries. To sign a release, see [Signing.txt](Distribution/Signing.txt).
Set `BUILD_NUMBER` when preparing another upload. The app bundle is replaced
as a unit with a new signed build. The CLI updater does not rewrite the bundle.

## Build the lightweight client from source

Requirements: macOS 14 or later and Xcode Command Line Tools with Swift 5.9 or
later. Keep the existing Threebot gateway and T3 Code running. The app opens the
gateway at the `HOST` and `PORT` in `$THREEBOT_HOME/.env` (default
`~/.threebot/.env`, which `threebot up` writes), or `http://127.0.0.1:3780/`.
This development build omits the bundled host.

From the repository root:

```sh
./script/build_and_run.sh
./script/build_and_run.sh --build-only
./script/build_and_run.sh --verify
```

The script builds `macos/dist/Threebot.app`, adds the existing Threebot icon,
and signs it locally. The build targets the current Mac architecture. This is
a local build, not a notarized release. Copy the app to your Applications folder
to use it outside the checkout.

The Run action uses the same script. Cmd-R reloads, Cmd-plus and Cmd-minus zoom,
and Cmd-0 restores actual size. File inputs open a Mac chooser, and downloads ask
where to save. External links open in the default browser. Files the page opens
in a new tab, such as Open original file, get their own window; close it with
Cmd-W.

## Microphone

Voice input and voice chat use the microphone. macOS asks the first time; only
the Threebot page can use it, never the camera. If voice input says
"not-allowed", turn on Threebot in System Settings › Privacy & Security ›
Microphone.

## Notifications

WebKit in an app refuses web notification permission and has no Push API, so
the app passes the page's notifications to macOS. They arrive while the app is
open, including in the background or minimized, not after it quits. macOS asks
for permission the first time; if it never asks, or you said no, turn on
Threebot in System Settings › Notifications. Clicking one brings the window forward and opens that Bot.
