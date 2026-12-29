# Remote connections: phone access, linked machines and node sync

Threebot connects to other devices in three different ways, and this guide explains which one you need, what each device does and how to set it up.

Each connection type solves a different problem. You can use one, two or all three at the same time; none of them needs the others. **Settings → Machines → Guided setup** walks you through any of them in the app, with live checks at every step.

## Short answer

1. **Want to use Threebot from your phone or another browser?** Turn on [Remote access](#1-remote-access): Tailscale for a private link, or a Cloudflare link if you can't install Tailscale.
2. **Have a second computer with T3 Code, such as a Mac and a Windows PC, and want Bots to code there?** Use [T3 machine linking](#2-t3-machine-linking).
3. **Run Threebot on two computers and want the same Bots, memory and Vault on both, so you can resume on the other when one is off?** Use [Threebot node sync and failover](#3-threebot-node-sync-and-failover).

Not sure? Open **Settings → Machines**. The three cards at the top show a **Recommended for you** badge based on what is already set up.

## The three connection types

| | Remote access | T3 machine linking | Threebot node sync & failover |
|---|---|---|---|
| What it is | A web address for this Threebot that works away from this computer | A connection between two computers that both run T3 Code | A sync partnership between two computers that both run Threebot |
| Use it when | You want to chat with your Bots, approve requests and get push notifications from your phone or another browser | You want Bots to run coding work, read files and move threads on another computer | You want the same Bots, memory and Vault on two computers, so you can resume on the other when one is off |
| What it needs | Tailscale on this computer and your phone, or a Threebot password for a Cloudflare link | T3 Code on both computers, linked in T3 Code or paired directly | Threebot on both computers, each with a private HTTPS address (usually Tailscale) |
| What you can do | Use the full app from anywhere: chat, approvals, Work, push | Pick where coding work runs, hand threads off, see files and live threads | Keep Bot profiles, memory, context snapshots and the encrypted Vault in sync, and use **Switch to** when a Threebot gateway goes offline (**Continue on** is separate — see T3 machine linking) |
| Where to set it up | Settings → Remote access | Settings → Machines → Machines | Settings → Machines → Threebot node sync & failover |

### 1. Remote access

Remote access gives this Threebot an HTTPS address your phone or another computer can open. The agents still run on this computer; the other device is a remote control.

- **Tailscale (private, recommended).** Tailscale builds a private network between your own devices. Threebot gets an address like `https://my-mac.tail1234.ts.net` that only your Tailscale account can open. It doesn't change.
- **Cloudflare link (public).** A `https://<random>.trycloudflare.com` address that works from any network without an account. Anyone with the link sees your Threebot sign-in page, so it needs a password, and it changes every time Threebot restarts.
- **Your own domain.** A fixed public address on your own domain with Google sign-in, through Cloudflare Access. See [Sign in with Google through Cloudflare](cloudflare-access.md).

### 2. T3 machine linking

T3 machine linking connects this computer's T3 Code to T3 Code on another computer, for example your Mac and a Windows PC. Once linked, Bots can run repos, builds and tests on the other computer, and you can move threads between them.

A linked machine reaches Threebot in one of two ways (the **route**):

- **Linked route ("Through T3's link").** T3 Code relays messages between the two computers. Threebot can read and message the other computer's threads, but not open its files or live threads.
- **Direct route ("Direct").** Threebot talks to the other computer's T3 Code itself, with its own session. Live threads, files, MCP servers and handoffs all work. Full-access T3 links upgrade to direct in one click (**Connect**); other links pair with a code from `t3 auth pairing create`.

**Settings → Machines → Where coding work runs** picks which computer Bots use for coding work, and where the work goes while it's asleep.

### 3. Threebot node sync and failover

Node sync connects two **Threebot** installations (two nodes). Synced snapshots preserve Bot profiles, memory, context snapshots, shared skills and the encrypted Vault across both computers. Takeover is not automatic, and the two outage actions work in different situations:

- **Switch to** appears when the current Threebot gateway itself is offline. It opens the other online Threebot node so you can keep working with the synced state.
- **Continue on** appears when the current Threebot gateway is still reachable, the Bot's current host machine is asleep or offline, and another local or directly linked T3 machine is online. Node sync is not a prerequisite for **Continue on** — it relies on a reachable gateway and an online local or directly linked T3 machine.

Node sync is separate from machine linking: linking shares **T3 Code** work between computers; node sync shares **Threebot's own data** between two Threebots. Two nodes are often linked machines too, but don't have to be.

## Which one do I need?

- "I want to chat with my Bots on my iPhone." → Remote access.
- "My Bots run on my Mac, but my code lives on my Windows PC." → T3 machine linking.
- "I run Threebot on a NAS and on my laptop, and want the laptop to keep going when the NAS is down." → Node sync, plus the [shared failover URL](#shared-failover-url) so your phone follows whichever is up.
- "I want all of that." → Set up Remote access first, then link the machines, then sync the nodes. Each step builds on the address the previous one set up.

## Glossary

- **Tailscale.** A free (for personal use) app that puts your devices on a private network, called a *tailnet*. Only devices signed in to your account can reach each other. Each device gets a fixed name ending in `.ts.net`.
- **HTTPS certificates (Tailscale).** A tailnet setting that lets Tailscale give your devices real `https://` addresses. Phones need HTTPS to install Threebot as an app and get push notifications.
- **Cloudflare tunnel.** A program (`cloudflared`) that gives this computer a public HTTPS address without opening ports on your router. Threebot's **Cloudflare link** is a free "quick tunnel" that changes on every restart.
- **Gateway.** The Threebot server on a computer (the `threebot up` process, port `3780` by default). "Threebot unreachable" means another computer can see the machine but not its gateway.
- **Node.** One Threebot installation taking part in node sync. A *primary* node creates the join code; the other node joins it.
- **Join code.** A one-time code like `TB-ABC123-DEF456-789XYZ` that the primary node creates. The other node enters it, with the primary's address, within 10 minutes to join. It works once.
- **Pairing code.** A one-time code from T3 Code on the *other* computer (`t3 auth pairing create`) that gives Threebot a direct route to it. Different from a join code: pairing codes are for T3 machine linking, join codes for node sync.
- **Direct vs. linked route.** How Threebot reaches another T3 machine. *Linked* goes through T3 Code's own link (read and message threads). *Direct* is Threebot's own session there (live threads, files, MCP and handoffs).
- **Private vs. relay address.** A private address (`100.x.y.z` on Tailscale, `192.168.x.y` or `10.x.y.z` at home) only your devices can reach. A relay or public address goes through the internet. Node sync only joins private addresses unless you allow a public one explicitly.

## Guided setup in the app

Open **Settings → Machines** (or **Settings → Remote access**) and choose **Guided setup**. Pick your goal:

1. **Open Threebot on my phone or another browser** (Remote access)
2. **Connect another computer for coding & handoffs** (T3 machine linking)
3. **Sync Bots & failover across two Threebot computers** (Threebot node sync)

Each step says which device it happens on (**On this computer**, **On your other computer**, **On your phone**), shows the exact address, code or command to copy, and runs live checks. When a check fails, it says what went wrong and what to try next, and links back to the matching section of this guide.

The walkthroughs below are the same steps, written out.

## Walkthrough: your phone over Tailscale

**On this computer** (the one running Threebot):

1. Install [Tailscale](https://tailscale.com/download) and sign in.
2. In the [Tailscale admin → DNS](https://login.tailscale.com/admin/dns), turn on **MagicDNS** and **HTTPS Certificates**.
3. In Threebot, open **Settings → Remote access** and turn on **Tailscale**. Threebot shows its address, such as `https://my-mac.tail1234.ts.net`, and a QR code.

**On your phone:**

1. Install Tailscale and sign in with the **same account**.
2. Scan the QR code (or open the address) in **Safari** on iPhone or **Chrome** on Android.
3. Add it to your Home Screen, open Threebot from the new icon, and turn on **Settings → Notifications → Push notifications**.

The phone install, push and what works from the phone are covered in [Use T3 Code from your phone](phone-access.md).

### Fallback: a Cloudflare link

Use this when you can't install Tailscale on the phone, for example on a work phone.

**On this computer:**

1. Open **Settings → Remote access** and set a **Password** (at least 8 characters). Anyone with the link sees the sign-in page.
2. Turn on **Cloudflare link**. Threebot downloads `cloudflared` if needed and shows a `trycloudflare.com` address and QR code.

**On your phone:** scan the QR code and sign in with the password. The address changes when Threebot restarts, so scan again after a restart.

### Shared failover URL

With two Threebot computers on the same tailnet, **Settings → Remote access → Shared failover URL (Tailscale Service)** gives them one permanent address, `https://threebot.<tailnet>.ts.net`, that opens whichever is up. Turn it on on both. Tailscale only lets *tagged* machines host it, and an admin approves each host. Details: [Self-hosting → Reaching it from your phone](self-hosting.md#reaching-it-from-your-phone).

## Walkthrough: a Mac and a Windows PC

Here the Mac runs Threebot and the Windows PC is the second computer. Swap them if yours is the other way round.

**On your other computer** (the Windows PC):

1. Install and open [T3 Code](https://t3.codes), and sign in to a provider.
2. Install Tailscale with the same account as the Mac, so the two computers can reach each other privately. (Being on the same home network also works.)

**On this computer** (the Mac):

1. In **T3 Code**, open **Settings → Connections → Linked environments** and link the Windows PC.
2. In Threebot, open **Settings → Machines**. The Windows PC appears in **Machines**, first as **Through T3's link**.
3. Choose **Connect** to upgrade to a direct route (full-access links), or **Pair** for a code (below).
4. Under **Where coding work runs**, set **Preferred machine** to the Windows PC. Bots now start coding work there, and fall back to the Mac while it's asleep.

### Direct pairing with a code

When **Connect** isn't offered, or the link isn't full access:

**On your other computer**, open a terminal and run:

```sh
t3 auth pairing create
```

It prints a one-time pairing code.

**On this computer**, in **Settings → Machines**, choose **Pair** next to that machine, paste the code and choose **Pair**. The machine's row changes to **Direct: live threads, files, MCP & handoffs**.

## Walkthrough: two Threebot nodes

Here the NAS is the **primary** node (the one whose Bots and Vault you keep) and the laptop **joins** it.

**On both computers:**

1. Install Threebot and run `threebot up`.
2. Turn on Tailscale in **Settings → Remote access**, so each node has a private HTTPS address. The joining node needs one too: the primary calls back to it during the join.

**On the primary** (the NAS):

1. Open **Settings → Machines → Threebot node sync & failover** and choose **Generate join code**.
2. Copy **This node's private address** and the code. The code works once, for 10 minutes.

**On the joining computer** (the laptop):

1. Open **Settings → Machines → Threebot node sync & failover → Join another node**. If the primary's address is detected, it shows as a button; otherwise paste it.
2. Paste the join code and choose **Join**. The laptop syncs right away and lists the NAS as a peer.

Join from the computer with the **empty** Vault. A node with no Vault yet adopts the primary's Vault key, so the synced Vault opens on both; a node that already has its own Vault keeps its own key and can't read the primary's.

After joining, nodes sync on their own; **Sync now** syncs immediately. To make your phone follow whichever node is up, add the [shared failover URL](#shared-failover-url).

## Troubleshooting

### Threebot unreachable (HTTP 502)

**What it means:** T3 Code sees the other computer, but its Threebot gateway didn't answer. HTTP 502 usually means Tailscale (or another proxy) is forwarding to a port where Threebot isn't running.

**What to try:**

1. On that computer, run `threebot status`. If Threebot is stopped, start it with `threebot up`, or restart it with `threebot service restart`. `threebot doctor` prints a fix for anything else it finds.
2. On that computer, open **Settings → Machines → Guided setup** and choose **Repair Tailscale link** (or run `threebot tailscale on` / restart Tailscale). Avoid turning Tailscale off in **Settings → Remote access** if that computer hosts a shared failover URL (`svc:threebot`), because turning Tailscale off clears the saved Service.
3. Make sure only one Threebot runs there and that port `3780` isn't taken by something else ([Gateway won't start](troubleshooting.md#gateway-won-t-start-or-port-3780-is-already-in-use)).
4. Back on this computer, choose **Check again** in the guided setup, or reopen **Settings → Machines**.

### Tailscale HTTPS certificates

**"HTTPS certificates are off for your tailnet":** open [Tailscale admin → DNS](https://login.tailscale.com/admin/dns), turn on **MagicDNS** and **HTTPS Certificates**, then turn Tailscale on again in **Settings → Remote access**. The first certificate can take up to a minute. On NixOS, TrueNAS, Synology or userspace Tailscale, set `TAILSCALE_SOCKET` in `~/.threebot/.env` (see [Troubleshooting](troubleshooting.md#tailscale-serve-issues)).

### Firewall and port checks

- Threebot listens on `127.0.0.1:3780` by default; Tailscale Serve forwards to it on one of ports 443, 8443, 8444, 8445 or 9443. Nothing needs to be open on your router.
- A local firewall (Windows Defender Firewall, macOS firewall, `ufw`) must allow Tailscale. On Windows, allow **Tailscale** on private networks when asked.
- Cloudflare links need outbound TCP 7844 (HTTP/2) to Cloudflare.
- To check from the other computer, open the node's address in a browser. You should see the Threebot app or its sign-in page. A browser error page means the address or Tailscale is the problem, not Threebot.

### Relay vs. private address

Node sync only joins addresses that resolve to private network addresses, such as Tailscale's `100.64.0.0/10` or a home `192.168.x.x`. If the join code panel says **This node's public address**, the other node would reach it over the internet. Either use the Tailscale address instead, or, on purpose, set `THREEBOT_CLUSTER_PEER_ORIGINS` on each node to the other node's exact HTTPS origin and restart. Tailscale traffic sent through a DERP relay still counts as private: it stays encrypted end to end, it's just slower.

### Join code rejected or expired

Join codes work once and expire after 10 minutes. Generate a new one on the primary and paste it straight away. Check you pasted the **primary's** address, not the joining computer's own, and that the joining computer has its own Tailscale address turned on.

### Machine stays on the linked route

If **Connect** isn't offered or fails, the T3 link isn't full access, or the other computer is asleep. Wake it, then pair with a code from `t3 auth pairing create` ([Direct pairing with a code](#direct-pairing-with-a-code)). Machines need T3 Code 0.1.9 or later to appear in **Settings → Machines** through T3's link.

More connection problems: [Troubleshooting → Tailscale & Cloudflare Remote Access](troubleshooting.md#6-tailscale-cloudflare-remote-access).
