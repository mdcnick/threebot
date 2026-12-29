# Route self-hosted AI Bots across Claude, Codex, Gemini and local models

Give each self-hosted Bot the subscription that suits its work, move routines to another provider when a plan runs out, and keep every run's prompt short and cache-friendly.

Threebot has no model of its own. Each Bot is a [T3 Code](https://t3.codes/) thread with its own model, each routine can run on a different model with its own fallback chain, and every model comes from a plan you already signed in to ([Use your existing Claude, Codex & Gemini subscriptions](existing-subscriptions.md)).

## Short answer

1. [Install Threebot](https://threebot.dev/#install) and sign in to two or more providers: in first-run setup, or later with **+ Add provider** in the model picker.
2. Pick each Bot's model in the model picker, and each routine's model in **Bot Details → Routines**.
3. Set **Settings → Models → Backup model** for chats, and give every unattended routine a **Fallback Model Chain** under **Bot Details → Routines → Advanced**.
4. Run routines in their own conversation (`freshSession`) and keep `MEMORY.md` short, so each run starts from a small, stable prompt.

## Split the work across your plans

A model belongs to a Bot or a routine, not to Threebot, so you can spread work across every plan you have. One possible split:

| Work | Example model | Why it fits |
|---|---|---|
| Many small scheduled checks: inbox, feeds, digests | Gemini through Antigravity, or a local model | Lots of short runs; a gate script skips quiet ones at zero tokens |
| Long coding sessions and refactors | Claude through Claude Code | Keeps your largest plan for the work that needs it |
| Reviews and second opinions | Codex | A model from another lab reads the work with fresh eyes |
| Private notes and offline work | A local model through Ollama | Nothing leaves your machine |

Pick by your own plans and results: this table is an example, not a ranking. The model picker lists every signed-in provider and its accounts, so two Bots on the same provider can also use two different accounts.

- **A Bot's model** is set in the model picker and kept for its whole conversation until you change it.
- **A routine's model** is set when you edit the routine in **Bot Details → Routines**. It can differ from the Bot's chat model, so a Bot can chat on Claude while its hourly check runs on Gemini.
- **Skills and tools follow the Bot.** Its skills in `.bot/skills/` and its `bot` tools (memory, Vault, routine progress, local docs) reach Claude Code, Codex, Antigravity and Pi alike, so switching models doesn't lose them ([Harnesses](harnesses.md)).

## When a plan hits its limit

Subscriptions have usage windows, and a busy day or an overnight batch can use one up. Threebot handles that in two places.

**Chats: the backup model.** In **Settings → Models → Backup model**, choose a model from another provider. When a Bot's turn fails because its plan is out of usage, rate limited, overloaded or down, the turn continues once on the backup, and the chat says which model took over and offers **Switch back**. Before sending, Threebot also checks T3 Code's usage windows and goes straight to the backup when the Bot's account is used up.

**Routines: the Fallback Model Chain.** In **Bot Details → Routines → Advanced**, list up to **6 models** from up to **3 providers**, for example Claude → Codex → Gemini through Antigravity → a local Ollama model. Two accounts on one provider count as one provider.

- On a capacity failure (out of usage, rate limited, overloaded, provider down), the run moves to the next model: never a model or account already tried, and never one whose usage window is used up.
- A run that hit its usage limit continues where it stopped, without repeating its work. Other capacity failures retry only if the run hadn't used any tools yet.
- A stop you asked for, a refused permission, a bad request or an unknown error never retries.
- Every decision is recorded and shown under **Advanced → Last failover**. A routine with no chain falls back once to the backup model.

Put a local model last in the chain if you want a run to finish even when every plan is used up. The **Usage Dashboard** shows which plan is running low, combining T3 Code's usage limits with Threebot's ledger of Bot and routine turns. Full rules: [Routines → Fallback Model Chains](routines.md#fallback-model-chains).

## Keep prompts small and cache-friendly

On every model call, an agent harness sends the conversation so far: the instructions, then each message and tool result. Providers keep a prompt cache, so a call that starts with the same text as a recent one rereads that part from cache instead of processing it again. Claude, OpenAI and Gemini all cache a repeated start of a prompt, and their API pricing charges cached input at a fraction of fresh input.

Within one run, each tool step repeats everything before it, so most of a long run's input is the same text sent again. Three habits keep that repeated part small and identical:

- **Keep memory short and stable.** A Bot's memory reaches every session as a snapshot at the end of its `AGENTS.md` instructions, capped at 200 lines or 8,000 characters. A short `MEMORY.md` makes a short start, and one that doesn't change between runs keeps that start identical. Put long material in `memory/notes/`, which the Bot reads only when it needs it through `memory_search`.
- **Run routines in their own conversation.** With `freshSession`, each run starts from the instructions and a short progress note (`routine_progress_read`, 8 KB at most) instead of weeks of chat. Every run then sends little, and repeats the same few kilobytes.
- **Skip the runs that would find nothing.** A **Zero-Token Gate Script** runs before each timed run and skips it without starting a model when nothing changed. A quiet run that does start can end with `(pass)` so it never notifies you ([Routines](routines.md#zero-token-gate-scripts)).

The [public stats](https://threebot.dev/stats/) show daily tokens per AI lab across opted-in installs. Those totals count cached input as well, which is why they run far above output.

## FAQ

### Can different Bots use different AI subscriptions?

Yes. Each Bot has its own model, so one Bot can run on Claude, another on Codex and a third on Gemini or a local model, all in one Threebot. Each routine can also have a model of its own.

### What happens when one subscription hits its rate limit?

A chat turn continues once on your backup model, and a routine moves along its Fallback Model Chain to the next provider. Threebot never retries a model or account it already tried, and it shows which model took over and why.

### How many models can a fallback chain have?

Up to 6 models from up to 3 providers. Two accounts on the same provider count as one, and a routine with no chain falls back once to your backup model.

### Can a local model be part of the chain?

Yes. A local model through Ollama is a model like any other, and putting it last means a run can still finish when every plan is used up, with nothing leaving your machine.

### Why do short memory files and fresh sessions keep costs down?

Each model call resends the conversation so far, and providers serve a repeated start of a prompt from their cache. A short, stable `MEMORY.md` and routines that start from a short progress note keep that repeated part small and unchanged, so most input is a cheap cache read.
