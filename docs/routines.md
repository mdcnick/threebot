# Routines

Automate recurring Bot work on T3 Code's scheduler — with natural-language schedules, quiet `(pass)` runs, Fallback Model Chains, Zero-Token Gate Scripts, progress notes, Bot handoffs, and inline editing.

## How Routines Work

Every routine is a **T3 Code scheduled task**, run in one of three places:

- **In the Bot's main chat (`bindToCurrentThread: true`, called from that chat):** Posts in main chat with normal notification settings; omit `freshSession` (or pass `freshSession: false` on update) to keep prior context, or set `freshSession: true` for fresh turns there.
- **In its own conversation (`bindToCurrentThread: false`, `freshSession: true`):** Runs in a dedicated T3 thread outside main chat, which shows one concise report line (`Completed`, `Passed quietly`, `Failed`, `Needs attention`, or `Running…`) with **Open**.
- **In a fresh thread per run (`new_thread`):** Starts a new thread each run (`bindToCurrentThread: false`, without `freshSession` — also the fallback on older T3 versions without `freshSession`), reporting back to the owning Bot.

## Natural-Language Schedules

Ask any Bot in chat:

- *"Check my GitHub notifications every weekday at 8:30am and summarize anything blocking a release."*
- *"Every 2 hours, scan the support queue and alert me only if a P0 ticket arrives."* (Background routines start with push alerts off — turn on **Finished** in **Bot Details → Routines** so hits notify while `(pass)` stays quiet.)
- For recurring memory cleanup, use **Memory → Tidy automatically** (**Weekly** or **Nightly**) instead of a chat schedule (it runs in the project root, not a Git worktree).

The Bot interprets your request in your timezone (**Settings → Timezone**, else server time), translates it into `schedule_task`'s `schedule` fields (fixed-time routines run on the scheduler's server clock — disclose if DST can shift the local hour), calls `schedule_task` with its `projectId` and a short `title`, and checks `nextRunAt` before confirming:

- **Default (background / quiet `(pass)`):** `bindToCurrentThread: false` and `freshSession: true` when offered (older T3 versions without `freshSession` start a new thread per run). Runs stay outside main chat so `(pass)` stays quiet and real runs leave a concise report line in chat.
- **Main chat:** Set `bindToCurrentThread: true` — called from the Bot's main chat, since it binds the caller's thread — only when a routine must post in or share context with main chat. Omit `freshSession` on creation, or set `freshSession: false` when updating an existing fresh-session task, to keep prior context.
- **Repairing a bound routine:** T3 rejects `bindToCurrentThread: false` + `freshSession: true` while a task is still bound. Update `scheduledTaskId` in two calls: first `bindToCurrentThread: false`, then `freshSession: true`.
- **Adopted / Git & shared projects:** Unbound Git routines may run in a default-branch worktree lacking git-ignored `.bot/` files or managed instructions (use **Memory → Tidy automatically** for memory cleanup, and account for worktree paths when local files are needed). In adopted or shared projects, Threebot cannot infer ownership from `projectId` alone (reports and handoffs wait until linked): direct the user to **Bot Details → Routines** and select **Link it to** `<Bot>`.

The Bot confirms what, when and where results go. You can also manage routines in **Bot Details → Routines**.

## Quiet `(pass)` Runs

When a routine runs outside the Bot's main chat and finds nothing worth interrupting you about, it finishes with `(pass)` alone or at the end of its last line:

```text
Nothing new in the inbox since 08:00. (pass)
```

- Threebot records the run as **Passed quietly** (`passed` in routine history).
- **No push notification** and **no in-app alert** are raised.
- Checklist or status lines that merely contain the word — such as `- lint (pass)` — are **not** treated as silent passes, so real status reports always come through normally.
- In the Bot's main chat, a `(pass)` reply remains visible in the transcript.

## Fallback Model Chains

- Configure a **Fallback Model Chain** per routine in **Bot Details → Routines → Advanced** with up to **6 models** across **3 provider families** (e.g. Claude → Codex → Ollama). On this machine the gateway stores chains in `.botapp/routine-fallbacks.json` (keyed by task id, removed with the routine); once T3 Code exposes `capabilities.routineFallbackModels`, the editor saves there instead.
- On **out of usage**, **rate limited**, **overloaded**, or **provider is down**, the gateway retries on the next eligible model in the chain (never the failed model, one already tried, or an exhausted account). Usage-limit runs resume via T3's continuation so prior work isn't repeated; other capacity failures retry only if no tools ran. Stops, refused permissions, bad requests, and unknown errors never retry.
- Routines without a chain fall back once to **Settings → Models → Backup model**. Decisions are recorded (`.botapp/model-failover.json`, `GET /api/model-failover?task=<id>`) and shown under **Advanced → Last failover**.

## Backup model for Bots

**Settings → Models → Backup model** is T3 Code's setting for new threads without a model. Because a Bot lives in one conversation with an explicit model, Threebot handles failover itself:

- On a capacity failure in a Bot's chat (same rules as above), the gateway continues once on the backup model and notes in chat which model took over, why, whether it finished, and a **Switch back** button (or why failover was declined). Sending on the backup keeps it until you switch back.
- Before sending, the app checks T3's usage windows and routes straight to a configured backup on a different, non-exhausted account when the primary account is used up.
- **Consecutive failure recovery:** After three or more consecutive observed failures (`consecutiveObservedFailures`), **Bot Details → Routines** shows a recovery card with the latest error and **Try another model** (no immediate run), **View history**, **Open conversation**, and **Run now**.

## Zero-Token Gate Scripts

A **Zero-Token Gate Script** runs a fast local shell command *before* waking an AI model on timed runs; if nothing changed, it exits early and spends **zero tokens**.

### How the Gate Contract Works

1. Before a timed run, T3 executes the script via `/bin/sh -c <script>` (`cmd.exe /d /s /c <script>` on Windows) in the routine's bound worktree (else project root), with a **60-second timeout**.
2. **Proceed (wake the Bot):** Exit `0`; stdout is **not** injected into the prompt.
3. **Skip (zero tokens):** Any non-zero exit skips the model and reschedules for the next slot.
4. **Timeout or launch error (fails closed):** Timeouts (60s) or spawn errors record the error and reschedule **without** waking the model.
5. **Timed runs only:** Manual **Test** / **Run now** and **webhook** routines bypass the gate (webhooks hide the gate field). Requires `scheduledTaskGateScripts` capability.

### Example: Stateless Git Change Check

```sh
test -n "$(git status --porcelain)"
```

### Example: Stateful Release / API Change Gate

To remember a cursor between runs, store it in a local file in the Bot or project folder (T3 exports no state-file variable):

```sh
set -eu
mkdir -p .bot
STATE_FILE=".bot/gate-release-etag"
PREV_ETAG=""
[ -f "$STATE_FILE" ] && PREV_ETAG="$(cat "$STATE_FILE")"

HEADERS="$(curl -fsSI https://api.github.com/repos/swk-tools/threebot/releases/latest)"
NEW_ETAG="$(printf '%s\n' "$HEADERS" | awk -F': ' 'tolower($1)=="etag" {gsub(/\r/,"",$2); print $2}')"

if [ -n "$NEW_ETAG" ] && [ "$NEW_ETAG" = "$PREV_ETAG" ]; then
  # Unchanged: skip the run (zero tokens).
  exit 1
fi

printf '%s\n' "$NEW_ETAG" > "$STATE_FILE"
exit 0
```

Keep gate scripts fast, read-only toward external systems, and free of hardcoded credentials.

## Progress Notes

Routines often start in fresh sessions, so multi-part workflows keep one compact progress note per routine (`.bot/routines/<safe-id>.md`):

- **Bot tools (`bot` MCP server):**
  - `routine_progress_read` (`threadId`, `routineId`): read the checkpoint at the start of a run.
  - `routine_progress_save` (`threadId`, `routineId`, `content`): replace the whole note (`""` clears it).
  - Both require `threadId` (the Bot's main thread) and `routineId` (from T3's `list_scheduled_tasks`).
- **Guardrails:** Capped at **8 KB** (~2,000 tokens), rejected if it holds control characters or secrets (passwords, keys, tokens belong in the Vault), and scoped to the owning Bot's folder.
- **Best practice:** Store a position (*"Triaged issues up to #264; #261 waiting on CI"*), not a log: run reports already stay in chat and history.
- **Inspect & clear in the UI:** **Bot Details → Routines** shows and clears it (`GET` / `DELETE /api/bots/<slug>/routines/<id>/progress`, with conflict protection if a run just updated it).

## Bot Handoffs Across Runs

Fresh-session routines don't remember prior `t3_thread_send` calls, and each wakes the other Bot. Handoffs keep a gateway ledger per **sending Bot + routine + item `key` + receiving Bot** to skip unchanged requests, log updates quietly, and read the last answer.

- **`routine_handoff_send`** (`bot` MCP server): `threadId` (your main thread), `routineId` (your routine), `toBot`, stable `key` (`invoice-1042`), an `evidenceRev` that changes only when the evidence changes (hash, `updatedAt`, or last event id), `message`, optional `changeSummary`, and `mode`:
  - `wake_if_changed` (default) delivers only when `evidenceRev` differs from the last wake; otherwise returns the last request and answer.
  - `record_only` logs an update without waking the other Bot; it never counts as a wake.
  - `force_wake` always delivers: only for your explicit request, due monitoring, or an uncertain write.
- **Same machine only:** both Bots must run on this gateway; for a Bot on another machine use `t3_thread_send`.
- **Answers:** delivered handoffs include a `[Routine handoff]` block with sender, routine, evidence, last request/answer, changes, `handoffId`, and `requestId`. **`routine_handoff_reply`** (`threadId`, `handoffId`, `requestId`, `answer`) lets the recipient answer that wake. **`routine_handoff_list`** pages both sides including record-only updates (check it before asking again); role `recipient` shows logged updates that need no answer.
- **Honest delivery:** wakes persist a fresh T3 command id first, count only once accepted, and retry unconfirmed wakes with the same id (never twice); refused ones don't count. Normal messages and `t3_thread_send` are untouched.
- **In the app:** handoff routines show a badge in **Bot Details → Routines** with live request/answer timelines; **Bot Details** and **Activity & Security** list recent handoffs.
- **Limits:** 300 groups (oldest trimmed first), 40 events each; Vault secrets and control characters are refused; deleting a Bot clears its handoffs (`GET /api/routine-handoffs?routineId=` or `?bot=`).

## Inline Editing, Alerts & Run History

- **Inline editing:** In **Bot Details → Routines**, edit **title**, **prompt**, **schedule**, **model / fallback chain**, and **gate script** in place.
- **Per-routine alerts:** Own-thread and new-thread routines start with **Finished**, **Failed**, and **Waiting** push alerts off. Toggle each per routine (`PUT /api/routine-alerts/<taskId>`).
- **Run history:** Up to **200 recent observations** per routine in `threebot.db` (`GET /api/routine-history`), linked to each run's thread and reply.
- **Manual trigger:** **Run now** tests a routine without changing its schedule.

## Worked example

[Schedule a daily GitHub repo digest](github-daily-digest.md) puts these pieces together: a copyable read-only prompt, a routine in its own conversation, `(pass)` on quiet days, a progress note, and an optional gate script.

Run them [24/7 on a home server](home-server-routines.md), on [your existing subscriptions](existing-subscriptions.md).
