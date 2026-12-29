# Contributing

```sh
npm run setup
npm run check
```

`npm run dev` serves the web app on port 5180 and proxies to a gateway on `127.0.0.1:3780`. `scripts/fixture.mts` runs the real gateway against a scripted T3, so most work needs no real agents.

To see the app with disposable data, run `node scripts/fixture.mts --scenario <name>` and open the printed URL, or `node scripts/local-pwa-dev.mts --scenario <name>` for hot reload. `interactions` covers questions, approvals and secret cards, including one that asks for several values (`fields`); `latest-t3` covers what newer T3 Code versions add (a child's approval in its parent chat, Force stop, one-time and policy-blocked routines, a Bot whose project was archived in T3 Code, a secret card with a sign-in link, T3's link, move and feedback cards pending and answered, its timeline items such as compactions, forks and background notices, and a request and an item newer than Threebot). `avatars` has many object avatars and answers the avatar editor's background drawings with a scripted definition. `release-notes` offers a fake next release with notes in T3 Code's format, gives the running version GitHub's generated notes and shows the "Updated to" notice, for Settings → Updates and the update button's popover (the button needs an installed copy run as a service, so it doesn't show in a fixture). `topics` gives Alpha several conversations beside every kind of T3 thread that isn't one, for the Topics list. `activity` puts fourteen Bots in different activities at once, with Alpha walking through a scripted turn and Theta waking for short runs, for checking the avatars. When T3 Code changes a contract Threebot reads, add it to a scenario in `scripts/fixture-scenarios.mts` and a check in `scripts/fixture.test.mts`.

To see whether a change makes long conversations, big rosters or the gateway quicker, run `node scripts/bench/run.mts --base origin/main`. It works offline with made-up data, alternates your checkout with the baseline in fresh processes, and prints medians and p95s for the pull request. Leave the machine idle while it runs.

Keep changes small and include a test. Bots are T3 Code threads. Build on the existing threads, projects, routines and environments.

## What to work on

[ROADMAP.md](ROADMAP.md) lists active work and open ways to help. A small bug fix can go straight to a PR. For a larger change, open a [proposal](https://github.com/swk-tools/threebot/issues/new?template=proposal.yml) so the scope, boundaries and first small slice are agreed in public before you build. Questions and ideas go in [Discussions](https://github.com/swk-tools/threebot/discussions).

## Coordinating work

Check [issues](https://github.com/swk-tools/threebot/issues) and [open PRs](https://github.com/swk-tools/threebot/pulls), including drafts, before starting. If someone else or a maintainer is already working on the same thing, offer a reproduction, device check, review or targeted fix there first instead of opening a parallel PR.

For work that will take a while, a short note on the issue is enough — no form or extra process needed. Say which slice you are taking and link a draft or fork when you have one (for example, “I'm handling the import limits. Could someone try a large workspace on Windows?”). Maintainers use that note to assign the issue, remove `help wanted` labels and keep the roadmap current so nobody duplicates your work.

If work overlaps, agree on one lead PR together. Maintainers can bring over useful commits with their original authorship and credit everyone who reported, reviewed or tested the change. Link partial work with `Refs #123` and use `Closes #123` only when the whole issue is addressed.

When claimed work or an open PR stalls, there is no fixed timer. Maintainers post a public heads-up on the issue or PR with a clear next step and, where practical, a handoff date before someone else picks it up. For user-facing regressions, maintainers may act sooner so users are not left blocked. Any handoff leaves your branch untouched and preserves attribution for your commits, design work, reports and testing. When maintainers fix or integrate an issue directly upstream, they link related contributor work and credit everyone involved rather than asking you to rebase a fork.

PRs that are ready for review (not drafts) are reviewed, tested and merged daily. Each day's merges ship together in one release, which credits every contributor.

## Roles, reviews & releases

### Contributor ladder
- **Contributor** — opens issues, reports bugs, tests changes and submits pull requests.
- **Triage** — labels, assigns, closes duplicates and helps coordinate issues and PRs.
- **Write collaborator** — reviews, approves and merges pull requests, and approves CI runs from external forks.

### Merge rules on `main`
- Every change lands through a pull request with all 20 required GitHub Actions checks green and at least 1 approving review.
- New pushes dismiss stale approvals, and the last person who pushed to a PR cannot approve their own push.
- Prefer merge commits rather than squashing so individual contributor commits and attribution stay intact.

### Who can approve what
[`.github/CODEOWNERS`](.github/CODEOWNERS) is the exact list.
- **Most changes:** any Write collaborator can approve and merge. If you would ship it, approve it and merge it, or turn on auto-merge. You don't need to wait for the repository owner.
- **Sensitive code and dependencies:** vault, sign-in, Bot permissions, network access, `server/gateway.mts`, telemetry, dependency manifests, build config and hand-written `threebot.dev` pages need `@warhammered`, `@cristianbdev` or `@n1stal`.
- **What builds, installs and updates Threebot:** `.github/`, the installers, `windows/`, the updater, the service, the `threebot` command, the release scripts and agent instruction files need `@n1stal`. Stable installs update themselves, so a mistake here reaches everyone.

### Deciding on proposals
A proposal goes ahead once two Write collaborators agree on it in the issue and none objects. Tag `@n1stal` only if you can't agree, or if it changes what Threebot is for.

### Release cadence
- **Stable releases:** at most **1 stable release per day** (except urgent security fixes); they are cut automatically each morning (Europe/Madrid) from code that has already been in a nightly for at least 12 hours. A release is held for a serious security problem, likely data loss, a broken update or a failed check. Style issues and ordinary bugs don't hold it. Stable release tags (`v*`) and `release/v*` branches are protected.
- **Nightly prereleases:** published automatically **every 4 hours** from `main` whenever new commits have landed since the last nightly, and pruned after 14 days.
