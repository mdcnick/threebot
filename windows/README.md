# Threebot for Windows

Threebot for Windows is distributed in two ways:

1. **One-Click Installer (`Threebot-Setup-<version>.exe`)**: A self-contained Windows setup executable built with Inno Setup. It installs per-user into `%LOCALAPPDATA%\Programs\Threebot` without requiring UAC elevation, sets up Start Menu and Startup shortcuts, and registers with Windows Apps & Features for clean uninstallation.
2. **Portable Bundle (`Threebot-<version>-win64.zip`)**: One portable folder with `Threebot.exe` and bundled Node runtime. There is no installer and no admin prompt.

## Using the Installer

Download and run `Threebot-Setup-<version>.exe`.
- **Zero UAC Elevation**: Installs per-user without administrative rights.
- **Automated / Silent Install**: Run with `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART` for unattended setups (e.g., winget / chocolatey).
- **Shortcut & Branding**: Automatically registers Start Menu, Desktop (optional), and Startup shortcuts with `threebot.ico`; the Start Menu and Desktop ones carry `AppUserModelID = Threebot`.
- **Upgrades and uninstall**: The installer stops the running gateway first (through `gateway.pid`), so an upgrade replaces its files and a silent upgrade starts it again in the background. It shares its folder with the portable bundle, so either one upgrades the other.

## Updates and rollback

**Settings → Updates** downloads `Threebot-Setup-<version>.exe` from the GitHub release, checks it against
`SHA256SUMS-windows` (SHA-256) and runs it silently. Nothing that worked is thrown away until the new
version proves it starts:

1. Before the upgrade replaces `app\` and `runtime\`, the installer moves the working copy into
   `%LOCALAPPDATA%\Programs\Threebot\rollback\` (with a copy of `Threebot.exe`) and writes
   `rollback\pending`: the old and new versions and the SHA-256 of the backed-up `node.exe` and
   `Threebot.exe`. A newer portable bundle does the same before it replaces the installed copy.
2. The next `Threebot.exe` start (the installer starts it with `--background`) puts the new version on
   trial: its gateway has 2 minutes to answer `/api/health` as that version.
3. If it does, the rollback copy is deleted. If it doesn't, `Threebot.exe` stops it, checks the backup
   against `rollback\pending`, moves it back, starts it and writes `%USERPROFILE%\.threebot\windows-update.json`,
   so the app shows that the update didn't start and was rolled back. An upgrade that fails part-way
   is rolled back by the installer itself.

While the installer runs, and while a launch tries an update or puts the old version back, it holds
`.update-trial.lock` in the install folder. Any other launch waits for it instead of touching
half-copied folders. A lock whose holder has exited is taken over at once.

Each step goes to `%USERPROFILE%\.threebot\logs\update.log`. Only one rollback copy is kept, and
installer downloads older than an hour are removed from the temp folder. After a rollback, Apps & Features
may still list the newer version until the next update. Check the rollback on an installed copy with
`windows\test-rollback.ps1` (CI runs it after building the installer).

## Using the Portable Bundle

```
Threebot-<version>-win64\
├── Threebot.exe        the launcher (Threebot icon, app window)
├── threebot.ico        icon for the shortcuts it creates
├── app\                the gateway and the built web app
├── runtime\node.exe    Node, against which the gateway runs
└── README.txt          the same steps, for whoever gets the folder
```

Double-click `Threebot.exe`. The first run copies `app\` and `runtime\` into
`%LOCALAPPDATA%\Programs\Threebot`, adds Threebot to the Start Menu and to the
Startup folder, starts the gateway in the background, and opens the app window
only once `http://127.0.0.1:3780/api/health` answers. Later runs reuse that copy.

| What | Where |
| --- | --- |
| App | `%LOCALAPPDATA%\Programs\Threebot` |
| Settings, token, Bots | `%USERPROFILE%\.threebot` |
| Log | `%USERPROFILE%\.threebot\logs\gateway.log` |
| Start Menu | `Threebot` |
| Autostart | Start Menu → Startup → `Threebot` (`--background`) |

## Why not Task Scheduler

Creating a scheduled task needs an elevated token on locked-down machines, and a
portable app must not ask for elevation. The launcher uses the per-user Startup
folder instead, which needs no privileges and does the same job: the gateway
starts when that user signs in.

`threebot up` writes the same pieces when you run it from a checkout: a runner
script (`%USERPROFILE%\.threebot\threebot-serve.cmd`) plus the Startup shortcut.
The gateway records its PID in `%USERPROFILE%\.threebot\gateway.pid`, which is
how restart and upgrade stop the old process.

## Building the installer

Building `Threebot-Setup-<version>.exe` requires Inno Setup 6 (`ISCC.exe`):

```powershell
powershell -ExecutionPolicy Bypass -File windows\build-installer.ps1
```

This compiles the portable bundle and produces `dist\windows\Threebot-Setup-<version>.exe`.

## Building the bundle

```powershell
# web\dist must exist: npm run build --prefix web
powershell -ExecutionPolicy Bypass -File windows\build-bundle.ps1
```

The build needs Node 22.18 or later, npm, Go, and either a warm npm cache or registry access.
It produces `dist\windows\Threebot-<version>-win64\` and a portable ZIP. The installer uses the same folder.

Both Windows downloads and the release tarball use `scripts/release-files.mts` to stage the gateway,
shared code, web app and offline guides. Only regular, top-level `docs/*.md` files go into `app\docs`.

The Windows build runs `npm ci --omit=dev --include=optional` in the staged server.
This keeps native dependencies like sharp and leaves your checkout untouched. Before the installer
builds, the packaged Node runtime checks the guides, dependencies and version.

The launcher is Go, so nothing here needs Visual Studio:

```powershell
powershell -ExecutionPolicy Bypass -File windows\launcher\build.ps1
```

`launcher/build.ps1` regenerates `threebot.ico` from `web\public\icon-512.png`
and compiles the icon and the requested version (defaulting to `package.json`) into a single Windows
resource with `goversioninfo`, so the exe, the Start Menu entry, the taskbar and
Explorer's Details tab all show Threebot's own branding. One resource file is
required: two `.syso` files with `.rsrc` sections cannot be linked into one exe.

## Window

`Threebot.exe` hosts Microsoft Edge's embedded **WebView2** runtime directly in a
native Win32 window owned 100% by `Threebot.exe`. This binds the running window
strictly to Threebot's process identity and taskbar icon:
- **Taskbar Grouping & Identity**: The process calls `SetCurrentProcessExplicitAppUserModelID("Threebot")`
  and sets `PKEY_AppUserModel_ID = "Threebot"`, ensuring the window lights up the pinned Threebot icon,
  shows `threebot.ico`, and provides a jump list context menu titled `Threebot` instead of Microsoft Edge.
- **Single Instance Activation**: Clicking the pinned icon or shortcut when Threebot is already open
  automatically activates and brings the existing Threebot window to the foreground. A newer
  portable bundle closes the open window first, so it can replace the installed `Threebot.exe`.
- **Isolated Profile**: The browser profile is isolated in `%USERPROFILE%\.threebot\browser`.
- **Fallback**: On systems where the WebView2 runtime is absent, the launcher automatically falls
  back to Chromium / Edge in dedicated standalone app mode with suppression flags (`--disable-fre`)
  and isolated browser profile directory. Without Edge or Chrome the default browser opens the URL.
