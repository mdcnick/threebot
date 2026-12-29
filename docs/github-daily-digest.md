# Schedule a daily GitHub repo digest with a self-hosted Bot

Schedule a read-only GitHub digest with Threebot on T3 Code. Get merged PRs, issues, failed checks and releases, with quiet days when nothing changes.

The digest is a T3 Code scheduled task that runs on your own computer and reads GitHub with your own sign-in.

## Short answer

1. [Install Threebot](https://threebot.dev/#install) and connect GitHub in **Settings → Apps** (or sign in to the `gh` CLI on the same computer).
2. Open a Bot and paste the request below, with your repository in place of `OWNER/REPO`.
3. In **Bot Details → Routines**, select **Run now** to see the first digest straight away.

The routine runs in its own conversation, so a quiet day ends with `(pass)`: Threebot records **Passed quietly** and sends no notification.

## What you need

- Threebot running on a computer that stays on. Bots only run while T3 Code and Threebot do ([Self-hosting](self-hosting.md)).
- Read access to the repository, through either:
  - the **GitHub** app: **Settings → Apps → Browse → GitHub**, then sign in with your GitHub account ([MCP servers](mcp.md)), or
  - the GitHub CLI signed in on that computer (`gh auth status` shows the account).
- A Bot whose model can call tools ([Harnesses](harnesses.md)).

## The request to paste

Send this to any Bot. The first paragraph tells the Bot how to schedule it; the rest becomes the routine's instruction.

```text
Create a routine in its own conversation that runs every weekday at 08:30 and follows these instructions:

Write a digest of OWNER/REPO covering what changed since the last digest.
Read only. Use the GitHub app, or the gh CLI if it is signed in on this computer.
Never comment, review, label, assign, merge, close, push, re-run jobs or edit anything.

At the start, call routine_progress_read to find where the last digest stopped
(first run: the last 24 hours). Then report, newest first, one line per item with its link:
1. Pull requests merged, pull requests opened, and pull requests waiting on review for over 2 days.
2. Issues opened or closed, calling out any labeled bug or regression.
3. Failed workflow runs on the default branch, with the workflow name.
4. New releases or tags.

Skip empty sections and keep the whole digest under 15 lines.
At the end, call routine_progress_save with the newest timestamp you covered.
If nothing changed, reply with one short line that ends with (pass).
```

The Bot creates the routine with `schedule_task` in your time zone (**Settings → Time Zone**). You can also make it yourself: **Bot Details → Routines → New routine**, paste only the instruction part, and choose the schedule there.

## What a digest looks like

An example for a made-up repository, `acme/widgets`:

```text
acme/widgets — since Tue 08:30

Pull requests
- Merged #412 "Retry uploads on 502" (@dana) https://github.com/acme/widgets/pull/412
- Opened #415 "Drop Node 18" (@lee) https://github.com/acme/widgets/pull/415
- Waiting 3 days for review: #398 "New settings layout" https://github.com/acme/widgets/pull/398

Issues
- New bug #416 "Crash when the cache folder is missing" https://github.com/acme/widgets/issues/416
- Closed #377 "Docs typo in README"

CI
- Failed: "test" on main at 7c1e2a9 (job "windows") https://github.com/acme/widgets/actions/runs/123456789

Releases
- v2.3.1 published https://github.com/acme/widgets/releases/tag/v2.3.1
```

And a quiet day:

```text
No merges, issues, CI failures or releases in acme/widgets since Tue 08:30. (pass)
```

## Stay silent when nothing changed

- **`(pass)` runs.** A routine that runs outside the Bot's main chat and ends with `(pass)` is recorded as **Passed quietly**, with no push and no in-app alert. In the main chat, `(pass)` is just text, so keep this routine in its own conversation ([Routines](routines.md#quiet-pass-runs)).
- **Get a ping when there is news.** Routines in their own conversation start with every alert off. In **Bot Details → Routines**, open the routine and turn on **Finished** under **Notifications**. Quiet runs still send nothing.
- **Spend zero tokens on quiet days (optional).** A gate script runs before the model wakes. It needs the `gh` CLI signed in on the computer and a T3 Code that supports gate scripts. Paste it into **Gate script** under the routine's advanced options:

```sh
set -eu
REPO="OWNER/REPO"
STATE=".bot/gate-digest-$(printf '%s' "$REPO" | tr '/' '-')"
mkdir -p .bot
NOW="$(gh api "repos/$REPO" --jq '.pushed_at')|$(gh api "repos/$REPO/issues?state=all&sort=updated&direction=desc&per_page=1" --jq '.[0].updated_at // ""')"
if [ -f "$STATE" ] && [ "$(cat "$STATE")" = "$NOW" ]; then
  exit 1 # nothing new: skip this run without starting a model
fi
printf '%s\n' "$NOW" > "$STATE"
exit 0
```

It compares the repository's last push and its most recently updated issue or pull request with the values it saved last time. Any non-zero exit skips the run. A timeout (60 seconds) or launch error also skips it, so a broken gate never wakes the model. The script is POSIX `sh`; on Windows the gate runs in `cmd.exe`, so leave it out there. A scheduled workflow that fails without any new push is not seen by this gate.

## Permissions and limits

- **"Read only" is an instruction, not a sandbox.** With **Settings → Permissions → Approvals** set to **Auto-review**, T3 Code checks actions as they come and can stop to ask you. With **Full access**, a Bot can run any command as your user. For a hard limit, give the Bot a credential that can only read: for example sign `gh` in with a fine-grained personal access token that has read-only access to just that repository.
- **Your account, your limits.** Calls use your GitHub sign-in and count against your account's API rate limit. One digest a day uses a handful of requests.
- **Runs on your computer.** The routine can only run while the computer is awake and Threebot is running. Because each digest starts from the progress note, the next one still covers everything since the last digest.
- **Progress note.** One note per routine, up to 8 KB, in the Bot's folder (`.bot/routines/`). It holds a position such as a timestamp, never secrets. View or clear it in **Bot Details → Routines**.
- **Gate scripts** run on timed runs only. **Run now** and webhook routines skip the gate.
- **History.** Threebot keeps the last 200 runs per routine, each linked to its conversation.

## Next steps

- Turn this into a weekly changelog draft with the **Release Notes Herald** template in the [catalog](https://threebot.dev/catalog/?tab=templates&item=release-notes-herald).
- Read the digest on your phone: [Use T3 Code from your phone](phone-access.md).
- Everything routines can do: [Routines](routines.md).

## FAQ

### Can the digest Bot change anything in my repository?

The prompt only reads and tells the Bot never to comment, merge, push or edit. That is an instruction, not a sandbox: the Bot has whatever access its GitHub sign-in has. For a hard limit, sign `gh` in with a fine-grained token that can only read that repository.

### What happens on days when nothing changed?

The Bot replies with one short line ending in `(pass)`. Threebot records the run as **Passed quietly** and sends no push notification. An optional gate script can skip quiet runs before a model starts, so they spend no tokens.

### Do I need a GitHub token or an AI API key?

No. The Bot reads GitHub with your own sign-in, through the GitHub app in **Settings → Apps** or the `gh` CLI, and runs on the Claude, Codex or Gemini subscription you already use with T3 Code. See [Use your existing subscriptions](existing-subscriptions.md).

### Can one digest cover several repositories or run on another schedule?

Yes. List several repositories in place of `OWNER/REPO`, or create one routine per repository. Change the time or days by asking the Bot, or edit the schedule in **Bot Details → Routines**.
