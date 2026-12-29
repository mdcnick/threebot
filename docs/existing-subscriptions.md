# Use your existing Claude, Codex & Gemini subscriptions with self-hosted bots

Run self-hosted AI Bots on the Claude, ChatGPT (Codex) and Gemini plans you already pay for, through T3 Code, with no per-token API bill and no Threebot account.

Threebot has no model, API or billing of its own. Each Bot is a long-lived [T3 Code](https://t3.codes/) thread, and T3 Code runs it through a provider's own agent harness (Claude Code, Codex, Antigravity and others), signed in with your own account. Whatever plan that account has is what your Bots use.

## Short answer

1. [Install Threebot](https://threebot.dev/#install). The installer sets up Node.js and T3 Code if they're missing.
2. In first-run setup (or **+ Add provider** in the model picker), sign in to Claude, Codex, Gemini or any other provider with the account that holds your subscription.
3. Create a Bot and pick its model. Optionally add a backup model and a fallback chain so a used-up plan or an outage moves work to another provider.

That's all: no API keys to paste, no usage-based bill from Threebot, and $0 markup on top of what you already pay.

## Which subscriptions work

Threebot uses whatever T3 Code can sign in to. The common ones:

| Plan you already have | Harness T3 Code runs | How you sign in |
|---|---|---|
| Claude (Pro, Max, Team) | Claude Code | Your Claude account, in setup or with `claude auth login` on a headless server |
| ChatGPT (Plus, Pro, Business) | Codex | Your ChatGPT account, through the Codex sign-in |
| Google AI / Gemini | Antigravity | Your Google account |
| Grok (xAI) | Grok Build | Your xAI account |
| Cursor, OpenCode, Pi, Hermes and other ACP agents | Their own harnesses | Each tool's own sign-in or key |
| None: local models | Ollama and other local runtimes | Nothing; the model runs on your hardware |

Each provider's own plan limits and terms still apply: Threebot doesn't raise or pool them. If you prefer pay-as-you-go API keys for a provider, that harness can use one instead; Threebot doesn't care which.

## How it works

- **A Bot is a T3 Code thread.** When you message a Bot, the Threebot gateway on your machine sends the turn to T3 Code, which runs it in the provider's harness with your sign-in. The answer streams back to your phone or desktop.
- **Threebot doesn't keep your provider sign-ins.** They live with T3 Code and each harness, not in Threebot's files. The T3 session token stays on the gateway and never reaches the browser.
- **One model per Bot, switch any time.** The model picker lists every signed-in provider and its accounts. Pick a Claude model for one Bot, Codex for another, a local model for a third.
- **Skills and tools follow the Bot across harnesses.** A Bot's skills live in `.bot/skills/` and are projected into Claude, Codex, Antigravity and Pi, and every harness gets the Bot's tools (memory, vault, routine progress, local docs). See [Harnesses](harnesses.md).

## Set it up step by step

1. **Install.** On macOS or Linux run `curl -fsSL https://threebot.dev/install.sh | sh`. On Windows run `irm https://threebot.dev/install.ps1 | iex` in PowerShell, or download `Threebot-Setup-<version>.exe` from [the latest release](https://github.com/swk-tools/threebot/releases/latest). The installer runs `threebot up`, which sets up T3 Code and a background service and opens Threebot at `http://127.0.0.1:3780`.
2. **Connect your providers.** First-run setup lists the providers T3 Code supports and connects them in the browser through T3 Code's own sign-in flow. On older T3 Code versions, or a server without a browser, it shows copy-paste terminal sign-in commands instead. Add more later with **+ Add provider** in the model picker.
3. **Create a Bot and choose its model.** Pick any signed-in model; the Bot keeps it for its whole conversation until you change it.
4. **Set a backup model.** In **Settings → Models → Backup model**, choose a model from another provider. When a turn fails because the plan is out of usage, rate limited, overloaded or the provider is down, Threebot continues it once on the backup and tells you which model took over.
5. **Give routines a fallback chain.** For scheduled work, open **Bot Details → Routines → Advanced** and add a Fallback Model Chain (below).
6. **Watch your limits.** The Usage Dashboard combines T3 Code's provider usage limits with Threebot's own ledger of Bot and routine turns, so you can see which plan is running low.

## Fallback model chains

A routine can list up to **6 models** across up to **3 provider families**, for example Claude → Codex → Gemini via Antigravity → a local Ollama model.

- When a run fails on capacity (out of usage, rate limited, overloaded, provider down), the gateway moves it to the next model: one model per failure, never a model or account already tried or one whose usage window is used up.
- A run that hit its usage limit continues on the next model without repeating what it already did. Any other capacity failure is retried only if the run hadn't used any tools yet.
- A stop you asked for, a refused permission or an unknown error is never retried.
- Every decision is recorded and shown under the routine as **Last failover**.

Before sending a chat message, Threebot also checks T3 Code's usage windows: if the Bot's account is used up and the backup's isn't, the message goes straight to the backup. Full rules: [Routines → Fallback Model Chains](routines.md#fallback-model-chains). To decide which plan does which work, see [Route Bots across Claude, Codex, Gemini and local models](multi-provider-fallback.md).

## What stays on your machine

- **Everything Threebot keeps is local.** Bot folders with Markdown memory and instructions, the encrypted Vault, routine history and the audit log live under `~/.threebot` on your own machine or server.
- **Nothing runs through a Threebot server.** There isn't one. Prompts go from the harness on your machine straight to the provider you chose, under that provider's own terms and data settings.
- **Local models keep it all on-device.** With Ollama or another local runtime, conversations never leave your hardware.
- **Usage stats are off unless you turn them on.** Optional anonymous stats are previewed before anything is sent; see [PRIVACY.md](../PRIVACY.md).

## Limits

- **Your plan's limits are the limits.** A subscription with a usage window can run out during a busy day; backup models and fallback chains soften that, but they don't add capacity.
- **Each provider's terms apply** to how you use its plan, including automated or scheduled use. Check them for anything you run unattended.
- **The computer has to be on.** Bots and routines run on the machine with T3 Code and Threebot. For around-the-clock routines, see [Run scheduled AI routines 24/7 on a Mac mini, home server, or TrueNAS](home-server-routines.md).

## FAQ

### Do I need an API key to use Claude, Codex or Gemini with Threebot?

No. Sign in to each provider with the account that holds your subscription, and T3 Code runs the provider's own harness with that sign-in. API keys work too if you prefer pay-as-you-go billing.

### Which plans work: Claude Pro or Max, ChatGPT Plus or Pro, Google AI Pro or Ultra?

Any plan the provider's own agent accepts. Claude Pro, Max and Team plans run through Claude Code, ChatGPT Plus, Pro and Business plans through Codex, and Google AI plans through Antigravity. Each plan's own usage limits and terms apply.

### Does Threebot charge for AI usage?

No. Threebot is free and MIT-licensed, with no account, paid tier or markup. You pay only your existing provider plans, or nothing with local models.

### Can different Bots use different subscriptions?

Yes. Each Bot has its own model, so one Bot can run on Claude, another on Codex and another on Gemini or a local model, all from the same Threebot.

### Can I mix subscriptions with local models?

Yes. A local model through Ollama is just another model in the picker, so one Bot can run locally while others use your plans, and a local model can be the last step of a routine's fallback chain.

### What happens when my plan runs out of usage?

A Bot's turn continues once on your backup model, and a routine moves along its fallback chain to the next provider. You see which model took over and why.

### Does my data go through Threebot's servers?

No. Threebot has no servers in the path. Everything it stores stays under `~/.threebot`, and prompts go from your machine to the provider you picked.
