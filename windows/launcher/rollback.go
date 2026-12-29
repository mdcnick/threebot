// Rollback for desktop updates.
//
// Whatever replaces the installed copy — Threebot-Setup-<v>.exe (installer.iss) or a newer portable
// bundle (prepare) — first moves the copy that works into <installDir>\rollback and writes
// rollback\pending:
//
//	from=<version in rollback\app>
//	to=<version being installed>
//	node_sha256=<SHA-256 of rollback\runtime\node.exe>
//	launcher_sha256=<SHA-256 of rollback\Threebot.exe, when there is one>
//
// While it builds the backup it keeps rollback\.in-progress, so a launch at that moment leaves the
// half-made backup alone.
//
// The next launch from the install folder puts the installed version on trial before anything else:
// its gateway must answer /api/health as that version within trialTimeout. Then the backup is
// discarded. If it doesn't, the launcher stops it, checks the backup is the one recorded (version and
// SHA-256), moves it back, starts it and writes %THREEBOT_HOME%\windows-update.json, which the gateway
// turns into the "didn't start, rolled back" notice. Nobody is left with an install that can't start.
//
// The SHA-256s catch a backup that was damaged or only partly written; the marker lives in the same
// per-user folder, so they are not a defence against a program already running as that user.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	rollbackDirName  = "rollback"
	pendingFileName  = "pending"
	inProgressName   = ".in-progress"
	trialLockName    = ".update-trial.lock"
	updateRecordName = "windows-update.json"
	// A little more than the 90 seconds `threebot update` gives a new version on macOS and Linux: the
	// first start after an install can be slow while antivirus scans the new files.
	trialTimeout = 2 * time.Minute
	// How long the version put back gets to answer before the launcher reports it isn't answering
	// either: as long as a first start, which antivirus can slow down just the same.
	restoredTimeout = 2 * time.Minute
	// How long a launch waits for the installer or another launch to let go of the trial lock: a
	// whole trial and rollback, and some time for the installer to finish copying files.
	busyWait = trialTimeout + restoredTimeout + 2*time.Minute
	// A lock whose holder can't be inspected (access denied) counts as held for this long.
	staleLockAfter = 30 * time.Minute
	// A launch writes its pid right after creating the lock: one still naming no pid after this was
	// left by a launch that died in between.
	pidlessLockAfter = 10 * time.Second
	// A backup marked in progress for longer than this was abandoned by an installer that died.
	inProgressFresh = 30 * time.Minute
)

// safeVersion is the version format releases use; anything else in a marker is refused.
var safeVersion = regexp.MustCompile(`^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)
var sha256Hex = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
var failedDirName = regexp.MustCompile(`^\.failed-\d+$`)

type updateMarker struct {
	From, To       string
	NodeSHA256     string
	LauncherSHA256 string
}

func parseMarker(data []byte) (updateMarker, error) {
	var m updateMarker
	for _, line := range strings.Split(string(data), "\n") {
		key, value, found := strings.Cut(strings.TrimSpace(line), "=")
		if !found {
			continue
		}
		value = strings.TrimPrefix(strings.TrimSpace(value), "\ufeff") // a VERSION file saved with a BOM
		switch strings.TrimSpace(key) {
		case "from":
			m.From = value
		case "to":
			m.To = value
		case "node_sha256":
			m.NodeSHA256 = strings.ToLower(value)
		case "launcher_sha256":
			m.LauncherSHA256 = strings.ToLower(value)
		}
	}
	if !safeVersion.MatchString(m.From) || !safeVersion.MatchString(m.To) {
		return m, fmt.Errorf("the rollback marker names no valid versions (from %q, to %q)", m.From, m.To)
	}
	if !sha256Hex.MatchString(m.NodeSHA256) {
		return m, errors.New("the rollback marker has no SHA-256 for the backed-up Node runtime")
	}
	if m.LauncherSHA256 != "" && !sha256Hex.MatchString(m.LauncherSHA256) {
		return m, errors.New("the rollback marker has a malformed SHA-256 for the backed-up launcher")
	}
	return m, nil
}

func (m updateMarker) encode() []byte {
	lines := []string{"from=" + m.From, "to=" + m.To, "node_sha256=" + m.NodeSHA256}
	if m.LauncherSHA256 != "" {
		lines = append(lines, "launcher_sha256="+m.LauncherSHA256)
	}
	return []byte(strings.Join(lines, "\r\n") + "\r\n")
}

func rollbackDir(installDir string) string { return filepath.Join(installDir, rollbackDirName) }

func readMarker(installDir string) (updateMarker, error) {
	data, err := os.ReadFile(filepath.Join(rollbackDir(installDir), pendingFileName))
	if err != nil {
		return updateMarker{}, err
	}
	return parseMarker(data)
}

func hasMarker(installDir string) bool {
	_, err := os.Lstat(filepath.Join(rollbackDir(installDir), pendingFileName))
	return err == nil
}

// backupInProgress reports an installer (or bundle) still building the backup.
func backupInProgress(installDir string, now time.Time) bool {
	info, err := os.Stat(filepath.Join(rollbackDir(installDir), inProgressName))
	return err == nil && now.Sub(info.ModTime()) < inProgressFresh
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// isRealDir reports a directory that is not a link: cleanup never follows a junction out of installDir.
func isRealDir(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0
}

// completeCopy reports a folder holding a runnable install: app\VERSION, the gateway and Node.
func completeCopy(dir string) bool {
	return safeVersion.MatchString(readVersion(filepath.Join(dir, "app"))) &&
		fileExists(filepath.Join(dir, "app", "server", "cli.mjs")) &&
		fileExists(filepath.Join(dir, "runtime", "node.exe"))
}

// matches reports whether the copy of one part (app, runtime or Threebot.exe) under base is the one
// the marker recorded.
func matches(base, name string, m updateMarker) error {
	switch name {
	case "app":
		if got := readVersion(filepath.Join(base, "app")); got != m.From {
			return fmt.Errorf("the app holds version %q, not %s", got, m.From)
		}
		if !fileExists(filepath.Join(base, "app", "server", "cli.mjs")) {
			return errors.New("the app is incomplete")
		}
		return nil
	case "runtime":
		return sumMatches(filepath.Join(base, "runtime", "node.exe"), m.NodeSHA256, "Node runtime")
	default:
		return sumMatches(filepath.Join(base, "Threebot.exe"), m.LauncherSHA256, "launcher")
	}
}

func sumMatches(file, want, what string) error {
	sum, err := fileSHA256(file)
	if err != nil {
		return fmt.Errorf("the %s can't be read: %w", what, err)
	}
	if !strings.EqualFold(sum, want) {
		return fmt.Errorf("the %s changed (SHA-256 %s, expected %s)", what, sum, want)
	}
	return nil
}

func backupParts(m updateMarker) []string {
	if m.LauncherSHA256 != "" {
		return []string{"app", "runtime", "Threebot.exe"}
	}
	return []string{"app", "runtime"}
}

// verifyBackup checks the whole backup is in rollback\ and is the one recorded when it was taken.
func verifyBackup(installDir string, m updateMarker) error {
	dir := rollbackDir(installDir)
	if !isRealDir(dir) {
		return errors.New("the rollback folder is missing")
	}
	for _, name := range backupParts(m) {
		if err := matches(dir, name, m); err != nil {
			return fmt.Errorf("backup: %w", err)
		}
	}
	return nil
}

func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	_ = os.Remove(path)
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// backupForUpdate moves a complete installed copy into rollback\ and records it, before a bundle
// replaces it (installer.iss does the same for Threebot-Setup). A backup still waiting on a trial is
// kept: the version in it is the last one known to start. The returned undo (nil when nothing moved)
// puts the moved copy back if the replacement then fails.
func backupForUpdate(installDir, to string) (undo func(), err error) {
	if !safeVersion.MatchString(to) {
		return nil, fmt.Errorf("refusing to back up for an invalid version %q", to)
	}
	dir := rollbackDir(installDir)
	if m, err := readMarker(installDir); err == nil && verifyBackup(installDir, m) == nil {
		m.To = to
		return nil, writeFileAtomic(filepath.Join(dir, pendingFileName), m.encode())
	}
	if !completeCopy(installDir) {
		return nil, nil // a fresh or incomplete install: nothing that worked to go back to
	}
	from := readVersion(filepath.Join(installDir, "app"))
	if isRealDir(dir) {
		if err := os.RemoveAll(dir); err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	sentinel := filepath.Join(dir, inProgressName)
	if err := os.WriteFile(sentinel, []byte("backing up\n"), 0o600); err != nil {
		_ = os.RemoveAll(dir)
		return nil, err
	}
	undo = func() {
		ok := true
		for _, name := range []string{"app", "runtime"} {
			if _, err := os.Lstat(filepath.Join(dir, name)); err != nil {
				continue
			}
			if isRealDir(filepath.Join(installDir, name)) {
				_ = os.RemoveAll(filepath.Join(installDir, name)) // a partial replacement
			}
			if err := os.Rename(filepath.Join(dir, name), filepath.Join(installDir, name)); err != nil {
				ok = false
			}
		}
		// Only drop rollback\ once everything is back: otherwise it holds the only working copy.
		if ok {
			_ = os.RemoveAll(dir)
		}
	}
	for _, name := range []string{"app", "runtime"} {
		if err := os.Rename(filepath.Join(installDir, name), filepath.Join(dir, name)); err != nil {
			undo()
			return nil, err
		}
	}
	m := updateMarker{From: from, To: to}
	if m.NodeSHA256, err = fileSHA256(filepath.Join(dir, "runtime", "node.exe")); err != nil {
		undo()
		return nil, err
	}
	if exe := filepath.Join(installDir, "Threebot.exe"); fileExists(exe) {
		if err := copyFile(exe, filepath.Join(dir, "Threebot.exe")); err == nil {
			m.LauncherSHA256, _ = fileSHA256(filepath.Join(dir, "Threebot.exe"))
		}
	}
	if err := writeFileAtomic(filepath.Join(dir, pendingFileName), m.encode()); err != nil {
		undo()
		return nil, err
	}
	_ = os.Remove(sentinel)
	return undo, nil
}

// restoreBackup swaps rollback\{app,runtime,Threebot.exe} back in. The copy that failed moves into a
// .failed-<n> folder first (Windows lets a running exe be renamed, not deleted), and every move is
// undone if a later one fails, so a failed restore leaves the new version as it was. A restore that
// was cut off (the PC shut down mid-way) resumes: a part already back in place, matching the marker,
// is left there.
func restoreBackup(installDir string, m updateMarker) error {
	dir := rollbackDir(installDir)
	var todo []string
	for _, name := range backupParts(m) {
		if matches(dir, name, m) == nil {
			todo = append(todo, name)
		} else if err := matches(installDir, name, m); err != nil {
			return fmt.Errorf("neither the backup nor the installed copy is the recorded %s: %w", name, err)
		}
	}
	failed := filepath.Join(installDir, fmt.Sprintf(".failed-%d", time.Now().UnixNano()))
	if err := os.MkdirAll(failed, 0o755); err != nil {
		return err
	}
	type move struct{ from, to string }
	var done []move
	undo := func() {
		for i := len(done) - 1; i >= 0; i-- {
			_ = os.Rename(done[i].to, done[i].from)
		}
	}
	rename := func(from, to string) error {
		if err := os.Rename(from, to); err != nil {
			return err
		}
		done = append(done, move{from, to})
		return nil
	}
	for _, name := range todo {
		current, backup := filepath.Join(installDir, name), filepath.Join(dir, name)
		if _, err := os.Lstat(current); err == nil {
			if err := rename(current, filepath.Join(failed, name)); err != nil {
				undo()
				return fmt.Errorf("couldn't move the failed %s aside: %w", name, err)
			}
		}
		if err := rename(backup, current); err != nil {
			undo()
			return fmt.Errorf("couldn't put the previous %s back: %w", name, err)
		}
	}
	if err := os.Remove(filepath.Join(dir, pendingFileName)); err == nil {
		_ = os.RemoveAll(dir)
	}
	_ = os.RemoveAll(failed) // best effort: a running Threebot.exe stays until cleanupLeftovers
	return nil
}

// discardBackup drops the rollback copy after a passed trial. Renaming it away first means a file
// that can't be deleted yet (antivirus, the indexer) never leaves a marker that restarts the trial.
func discardBackup(installDir string) error {
	dir := rollbackDir(installDir)
	trash := filepath.Join(installDir, fmt.Sprintf(".failed-%d", time.Now().UnixNano()))
	if err := os.Rename(dir, trash); err == nil {
		_ = os.RemoveAll(trash)
		return nil
	}
	if err := os.Remove(filepath.Join(dir, pendingFileName)); err != nil && !os.IsNotExist(err) {
		return err
	}
	_ = os.RemoveAll(dir)
	return nil
}

// cleanupLeftovers removes what earlier restores couldn't delete yet, and a rollback folder no marker
// describes (an interrupted commit), so old copies never pile up. It only runs on an install folder
// with a complete copy and no update pending, so it never deletes the last working copy.
func cleanupLeftovers(installDir string, now time.Time) {
	if hasMarker(installDir) || !completeCopy(installDir) {
		return
	}
	entries, err := os.ReadDir(installDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if failedDirName.MatchString(entry.Name()) && isRealDir(filepath.Join(installDir, entry.Name())) {
			_ = os.RemoveAll(filepath.Join(installDir, entry.Name()))
		}
	}
	if dir := rollbackDir(installDir); isRealDir(dir) && !backupInProgress(installDir, now) {
		_ = os.RemoveAll(dir)
	}
}

const (
	processQueryLimitedInformation = 0x1000
	stillActive                    = 259
)

// processAlive reports whether pid is a running process (a pid that can't be opened for another
// reason, such as access, counts as running).
func processAlive(pid int) bool {
	h, err := syscall.OpenProcess(processQueryLimitedInformation, false, uint32(pid))
	if err != nil {
		return errors.Is(err, syscall.ERROR_ACCESS_DENIED)
	}
	defer syscall.CloseHandle(h)
	var code uint32
	if err := syscall.GetExitCodeProcess(h, &code); err != nil {
		return true
	}
	return code == stillActive
}

// lockHolderAlive reports whether pid is still the process that wrote a lock at lockTime: running,
// and started before then. Windows reuses pids, so a process that started later is someone else. A
// process that can't be inspected (another user's, a protected one) holds it for staleLockAfter.
func lockHolderAlive(pid int, lockTime, now time.Time) bool {
	h, err := syscall.OpenProcess(processQueryLimitedInformation, false, uint32(pid))
	if err != nil {
		if errors.Is(err, syscall.ERROR_ACCESS_DENIED) {
			return now.Sub(lockTime) < staleLockAfter
		}
		return false // no such process
	}
	defer syscall.CloseHandle(h)
	var code uint32
	if err := syscall.GetExitCodeProcess(h, &code); err == nil && code != stillActive {
		return false
	}
	var created, exited, kernel, user syscall.Filetime
	if err := syscall.GetProcessTimes(h, &created, &exited, &kernel, &user); err != nil {
		return now.Sub(lockTime) < staleLockAfter
	}
	return !time.Unix(0, created.Nanoseconds()).After(lockTime.Add(2 * time.Second))
}

// errLockHeld means another launch, or the installer, holds the trial lock.
var errLockHeld = errors.New("another launch or the installer is busy with the update")

// acquireTrialLock keeps two launches (the installer's --background run and a click on the shortcut),
// and a launch and the installer, from trying, restoring or copying at the same time. The returned
// func releases it. A holder that is alive keeps it however long it takes (an installer waiting on a
// dialog); one that is gone loses it at once. Only a lock naming no pid falls back to its age.
func acquireTrialLock(installDir string, now time.Time) (func(), error) {
	lock := filepath.Join(installDir, trialLockName)
	mine := strconv.Itoa(os.Getpid())
	var createErr error
	for attempt := 0; attempt < 3; attempt++ {
		f, err := os.OpenFile(lock, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			fmt.Fprintf(f, "%s\n", mine)
			f.Close()
			return func() {
				// Only our own: never a lock someone else took over after us.
				if data, err := os.ReadFile(lock); err == nil && strings.TrimSpace(string(data)) == mine {
					_ = os.Remove(lock)
				}
			}, nil
		}
		info, statErr := os.Stat(lock)
		if statErr != nil {
			// Released between the two calls, or still being deleted: try again shortly. A folder
			// that never lets the lock be created is reported once the attempts run out.
			createErr = err
			time.Sleep(50 * time.Millisecond)
			continue
		}
		createErr = nil
		data, _ := os.ReadFile(lock)
		var stale bool
		if pid, pidErr := strconv.Atoi(strings.TrimSpace(string(data))); pidErr == nil && pid > 0 {
			stale = !lockHolderAlive(pid, info.ModTime(), now)
		} else {
			stale = now.Sub(info.ModTime()) >= pidlessLockAfter
		}
		if !stale {
			return func() {}, errLockHeld
		}
		_ = os.Remove(lock) // left by a launcher or installer that died
	}
	if createErr != nil {
		return func() {}, fmt.Errorf("couldn't create the update lock: %w", createErr)
	}
	return func() {}, errLockHeld
}

// waitForTrialLock takes the trial lock, waiting up to timeout for whoever holds it. A folder the
// lock can't be created in at all isn't waited on: the copy that follows reports why.
func waitForTrialLock(installDir string, timeout time.Duration) (func(), bool) {
	deadline := time.Now().Add(timeout)
	for {
		release, err := acquireTrialLock(installDir, time.Now())
		if err == nil {
			return release, true
		}
		if !errors.Is(err, errLockHeld) {
			return func() {}, true
		}
		if !time.Now().Before(deadline) {
			return func() {}, false
		}
		time.Sleep(time.Second)
	}
}

// updateRecord is what the gateway reads from windows-update.json (see server/release.mts).
type updateRecord struct {
	Kind    string `json:"kind"` // "updated", "rolledBack" or "failed"
	From    string `json:"from"`
	To      string `json:"to"`
	At      string `json:"at"`
	Healthy bool   `json:"healthy"`
	Reason  string `json:"reason,omitempty"`
}

func writeUpdateRecord(home string, record updateRecord) error {
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(home, 0o755); err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(home, updateRecordName), append(data, '\n'))
}

// updateLog appends to %THREEBOT_HOME%\logs\update.log in the gateway's format, so the whole story of
// an update — download, checksum, installer, trial, rollback — reads in one place.
func updateLog(home string, now func() time.Time) func(string) {
	return func(line string) {
		dir := filepath.Join(home, "logs")
		if os.MkdirAll(dir, 0o755) != nil {
			return
		}
		f, err := os.OpenFile(filepath.Join(dir, "update.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			return
		}
		defer f.Close()
		fmt.Fprintf(f, "%s %s\n", now().UTC().Format("2006-01-02T15:04:05.000Z"), line)
	}
}

// gatewayOps is how a trial starts, stops and asks the gateway; tests stand in for it.
type gatewayOps struct {
	start func(appDir, nodeExe string) error
	stop  func()
	// waitFor reports whether the gateway answers /api/health as version within timeout.
	waitFor func(version string, timeout time.Duration) bool
	log     func(string)
	now     func() time.Time
}

type trialOutcome int

const (
	noTrial     trialOutcome = iota // nothing was waiting for a trial
	trialPassed                     // the new version answered; its backup is gone
	trialRolled                     // the new version didn't answer; the previous one is back
	trialStuck                      // the new version didn't answer and the backup couldn't be restored
	trialBusy                       // another launch (or the installer) is busy with the update
)

// settleUpdate runs before the gateway is started normally, only for the install folder itself. With
// outcome noTrial the caller goes on as usual; with trialBusy it waits and asks again; with any other,
// a gateway was started.
func settleUpdate(installDir, home string, ops gatewayOps) trialOutcome {
	if backupInProgress(installDir, ops.now()) {
		return trialBusy // the installer or a bundle is moving the working copy aside right now
	}
	// Taken before anything is looked at: the installer holds it (with its own pid) from before it
	// moves the working copy aside until every file is in place, and another launch holds it while it
	// tries an update or puts the old version back.
	release, err := acquireTrialLock(installDir, ops.now())
	if errors.Is(err, errLockHeld) {
		return trialBusy
	} else if err != nil {
		// Nothing can be moved in a folder this launch can't write to: start as usual.
		if hasMarker(installDir) {
			ops.log("Windows update: " + err.Error() + "; leaving the update for a later launch")
		}
		return noTrial
	}
	defer release()
	defer func() { cleanupLeftovers(installDir, ops.now()) }()
	if !hasMarker(installDir) {
		return noTrial
	}

	m, err := readMarker(installDir)
	if err != nil {
		// Without a version and hashes to check it against, the backup can't be trusted to restore.
		if completeCopy(installDir) {
			ops.log("Windows update: discarding a rollback copy whose marker can't be read: " + err.Error())
			_ = discardBackup(installDir)
		} else {
			ops.log("Windows update: leaving a rollback copy whose marker can't be read: " + err.Error())
		}
		return noTrial
	}
	appDir := filepath.Join(installDir, "app")
	nodeExe := filepath.Join(installDir, "runtime", "node.exe")
	complete := completeCopy(installDir)
	installed := readVersion(appDir)

	cutOff := false
	if complete && installed == m.From && m.From != m.To {
		if matches(installDir, "runtime", m) == nil {
			// The update never landed (the installer put the old copy back itself): nothing to try.
			ops.log(fmt.Sprintf("Windows update: %s wasn't installed (found %s); discarding its rollback copy", m.To, installed))
			_ = discardBackup(installDir)
			return noTrial
		}
		// The old app is back but not its Node: a rollback cut off halfway. Finish it.
		complete, cutOff = false, true
	}

	// Whatever is installed now is on trial: usually `to`, or a later version installed over a
	// backup that was kept because `to` never got its trial.
	target := m.To
	if complete {
		target = installed
	}
	reason := ""
	if complete {
		ops.log(fmt.Sprintf("Windows update: trying %s (was %s); it has %s to answer", target, m.From, trialTimeout))
		ops.stop() // whatever answers on the port now is not the version on trial
		if err := ops.start(appDir, nodeExe); err != nil {
			reason = "it couldn't start: " + err.Error()
		} else if ops.waitFor(target, trialTimeout) {
			if err := discardBackup(installDir); err != nil {
				ops.log("Windows update: couldn't remove the rollback copy yet: " + err.Error())
			}
			_ = writeUpdateRecord(home, updateRecord{Kind: "updated", From: m.From, To: target, At: ops.now().UTC().Format(time.RFC3339Nano), Healthy: true})
			ops.log(fmt.Sprintf("Windows update: %s is running; removed the rollback copy of %s", target, m.From))
			return trialPassed
		} else {
			reason = fmt.Sprintf("it stopped or didn't answer as %s within %s", target, trialTimeout)
		}
	} else if cutOff {
		reason = "an earlier rollback was cut off halfway"
	} else {
		reason = "the installed copy is incomplete"
	}

	ops.log(fmt.Sprintf("Windows update: %s failed (%s); rolling back to %s", target, reason, m.From))
	ops.stop()
	if err := restoreBackup(installDir, m); err != nil {
		ops.log("Windows update: couldn't roll back: " + err.Error())
		_ = writeUpdateRecord(home, updateRecord{Kind: "failed", From: m.From, To: target, At: ops.now().UTC().Format(time.RFC3339Nano), Reason: reason + "; rollback failed: " + err.Error()})
		if complete {
			// Leave the new version running if it ever comes up; its backup stays for another try.
			_ = ops.start(appDir, nodeExe)
		}
		return trialStuck
	}
	// Written before the old gateway starts, so its start-up reads it and shows the notice.
	record := updateRecord{Kind: "rolledBack", From: m.From, To: target, At: ops.now().UTC().Format(time.RFC3339Nano), Reason: reason}
	_ = writeUpdateRecord(home, record)
	record.Healthy = ops.start(appDir, nodeExe) == nil && ops.waitFor(m.From, restoredTimeout)
	if record.Healthy {
		ops.log(fmt.Sprintf("Windows update: rolled back to %s, which is running", m.From))
	} else {
		ops.log(fmt.Sprintf("Windows update: rolled back to %s, which isn't answering either", m.From))
	}
	_ = writeUpdateRecord(home, record)
	return trialRolled
}
