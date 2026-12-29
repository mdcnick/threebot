# Use T3 Code from your phone with a self-hosted Bot

Use Threebot to chat with T3 Code Bots, approve actions and get alerts on iPhone or Android while agents run on your own computer.

Each Bot is a T3 Code thread on that computer. Threebot serves a phone app for it over a private or signed-in HTTPS link, so you can also answer questions and get push notifications while the agents keep running at home.

## Short answer

1. [Install Threebot](https://threebot.dev/#install) on the computer that runs T3 Code, and leave it on.
2. On that computer, open the account menu and choose **Get Threebot for mobile**. Scan the QR code with your phone.
3. Add the page to your Home Screen, then turn on **Settings → Notifications → Push notifications** and select **Send test**.

If the QR dialog says your phone can't reach the computer yet, pick a link type first (below).

## Pick how your phone reaches the computer

Your phone needs an HTTPS address for the computer. **Settings → Remote access** sets each of these up:

| Link | Address | Sign-in | Good for |
|---|---|---|---|
| Tailscale (recommended) | `https://<machine>.<tailnet>.ts.net` | Your Tailscale account, plus your Threebot password if you set one | Daily use: private and fixed |
| Cloudflare link | `https://<random>.trycloudflare.com` | Your Threebot password | Trying it out: no account, but the link changes on every restart |
| Your own domain | `https://bot.example.com` | Google, through Cloudflare Access | A fixed public address that only your accounts can open |

- **Tailscale:** install Tailscale on the computer and the phone with the same account, turn on HTTPS certificates in the Tailscale admin, then turn on Tailscale in **Settings → Remote access**.
- **Cloudflare link:** set a password in **Settings → Remote access**, then turn on **Cloudflare link**. Anyone who has the link sees the sign-in page.
- **Your own domain:** follow [Sign in with Google through Cloudflare](cloudflare-access.md).

More detail, including a shared failover address for several computers: [Self-hosting → Reaching it from your phone](self-hosting.md#reaching-it-from-your-phone).

Not sure whether you need remote access, machine linking or node sync? [Remote connections](remote-connections.md) compares all three and walks through each one device by device.

## Install it on your phone

- **iPhone or iPad:** open the link in **Safari**, tap **Share → Add to Home Screen**, and open Threebot from the new icon. Push needs iOS 16.4 or later and the Home Screen app. Full guide: [Mobile Setup — iOS](mobile-ios.md).
- **Android:** open the link in **Chrome**, tap **Install app** (or **⋮ → Add to Home screen → Install**). Threebot appears in the app drawer and the Share Sheet. Full guide: [Mobile Setup — Android](mobile-android.md).

## What you can do from your phone

- **Chat with your Bots and Rooms.** Every message goes to the Bot's T3 Code thread on your computer, with the same model, files and memory as on the desktop.
- **Approve and answer.** Tool approvals, questions and secret requests show up as cards. **Work** in the sidebar counts everything waiting on you, across all Bots.
- **Watch the Bot browse.** Choose **Open computer** from the conversation menu or a browser screenshot. Tap the image itself for the original picture. The live view starts in watch mode. Use **Take control** to interact, then **Hand back** when you’re done. Close the view to return to your draft.
- **Get notified.** Push notifications open the exact Bot, routine run or request. Mute a noisy Bot in **Bot Details → Notifications**.
- **Send things in.** Attach photos, camera shots and files with **+** in the composer, or share from other apps ("Share to a Bot"; on iPhone through a Shortcut).
- **Check routines.** Scheduled work, such as a [daily GitHub digest](github-daily-digest.md), reports in its own conversation and can ping you only when there is news.
- **Sign in to apps.** When a Bot connects an app that uses OAuth, finish the sign-in by pasting the callback URL back into Threebot ([iOS](mobile-ios.md#4-phone-oauth-pkce-flow-mcp-server-sign-in), [Android](mobile-android.md#5-remote-access-phone-oauth-on-android)).

## Limits and safety

- **The computer does the work.** Bots run only while that computer is awake and T3 Code and Threebot are running. Your phone is a remote control, not a second copy.
- **Don't open the app to the internet unprotected.** By default Threebot listens on `127.0.0.1` with no sign-in. Use Tailscale, Cloudflare Access or a password, never a plain open port ([Self-hosting](self-hosting.md#keep-the-app-off-the-public-internet)).
- **Passwords lock out guessing.** Five wrong passwords lock that client out for 15 minutes.
- **Quick-tunnel links change on restart.** After a restart, scan the new QR code; on iPhone you may need to add it to the Home Screen and allow notifications again. Tailscale or your own domain avoid this.

Something not working? [Troubleshooting](troubleshooting.md) covers push, sign-in and connection problems.

## FAQ

### How do I use self-hosted T3 Code Bots from my phone without opening router ports?

Turn on Tailscale or a Cloudflare link in **Settings → Remote access**. Both connect out from your computer, so there is no port to forward on your router. Tailscale keeps the address private to your own devices; a Cloudflare link works anywhere and asks for your Threebot password; your own domain with [Cloudflare Access](cloudflare-access.md) adds Google sign-in.

### Do I need an App Store app on iPhone or Android?

No. On iPhone or iPad, open the link in Safari and add it to the Home Screen (push needs iOS 16.4 or later); on Android, install it from Chrome. Native [iPhone](mobile-ios.md#7-native-iphone-app-beta) and [Android](mobile-android.md#6-native-android-app-beta) apps are in early beta for testers, but the Home Screen app is the one to use every day.

### Do my T3 Code Bots keep running when I lock my phone?

Yes. The Bots, T3 Code and Threebot run on your computer or server, and the phone only shows the conversation and sends your messages and approvals. Push notifications tell you when a Bot needs you or a routine has news, as long as that computer stays awake.

### How is Threebot's phone app different from using T3 Code's own client?

Threebot is a messaging app built around Bots: each Bot is one long-lived T3 Code thread with a face, memory and routines. On the phone you get Rooms where several Bots talk, a Work inbox of everything waiting on you, approval cards, a live view of a Bot's browser you can take over, and the encrypted Vault for logins. Every Bot is still a normal T3 Code thread you can open in T3 Code.

### Is the connection private and encrypted?

Yes. Every option uses HTTPS: Tailscale lets only devices on your own tailnet in, a Cloudflare link asks for your Threebot password, and your own domain with Cloudflare Access asks for Google sign-in. Chats and memory stay on your computer, because Threebot has no relay or server of its own; with a Cloudflare link or domain, traffic passes through Cloudflare's network like any Cloudflare-proxied site.
