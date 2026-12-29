package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// writeInstall lays out <installDir>\{app,runtime,Threebot.exe} for one version.
func writeInstall(t *testing.T, installDir, version string) {
	t.Helper()
	for name, content := range map[string]string{
		"app/server/cli.mjs": "// " + version,
		"app/VERSION":        version,
		"runtime/node.exe":   "node for " + version,
		"Threebot.exe":       "launcher for " + version,
	} {
		file := filepath.Join(installDir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// upgrade simulates what installer.iss and prepare do: back up `from`, then lay `to` down in its place.
func upgrade(t *testing.T, installDir, from, to string) {
	t.Helper()
	writeInstall(t, installDir, from)
	if _, err := backupForUpdate(installDir, to); err != nil {
		t.Fatal(err)
	}
	writeInstall(t, installDir, to)
}

// fakeGateway stands in for node.exe: it "answers" as whatever version the app folder held when it
// was started, if that version is in `works`.
type fakeGateway struct {
	installDir string
	works      map[string]bool
	running    string
	starts     []string
	stops      int
	logs       []string
	now        time.Time
}

func (g *fakeGateway) ops() gatewayOps {
	return gatewayOps{
		start: func(appDir, nodeExe string) error {
			if !fileExists(nodeExe) {
				return fmt.Errorf("no node at %s", nodeExe)
			}
			g.running = readVersion(appDir)
			g.starts = append(g.starts, g.running)
			return nil
		},
		stop:    func() { g.stops++; g.running = "" },
		waitFor: func(version string, _ time.Duration) bool { return g.running == version && g.works[version] },
		log:     func(line string) { g.logs = append(g.logs, line) },
		now:     func() time.Time { return g.now },
	}
}

func newFake(installDir string, works ...string) *fakeGateway {
	g := &fakeGateway{installDir: installDir, works: map[string]bool{}, now: time.Now()}
	for _, v := range works {
		g.works[v] = true
	}
	return g
}

func readRecord(t *testing.T, home string) updateRecord {
	t.Helper()
	var r updateRecord
	if err := json.Unmarshal([]byte(readFile(t, filepath.Join(home, updateRecordName))), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestParseMarkerRefusesAnythingButVersionsAndHashes(t *testing.T) {
	sum := strings.Repeat("ab", 32)
	m, err := parseMarker([]byte("from=0.1.55\r\nto=0.1.56-nightly.20261214.3\r\nnode_sha256=" + strings.ToUpper(sum) + "\r\nlauncher_sha256=" + sum + "\r\n"))
	if err != nil {
		t.Fatal(err)
	}
	if m.From != "0.1.55" || m.To != "0.1.56-nightly.20261214.3" || m.NodeSHA256 != sum || m.LauncherSHA256 != sum {
		t.Fatalf("parsed wrongly: %+v", m)
	}
	for _, bad := range []string{
		"from=..\\..\\Windows\nto=0.1.56\nnode_sha256=" + sum,
		"from=0.1.55\nto=0.1.56 & calc.exe\nnode_sha256=" + sum,
		"from=0.1.55\nto=0.1.56",
		"from=0.1.55\nto=0.1.56\nnode_sha256=xyz",
		"from=0.1.55\nto=0.1.56\nnode_sha256=" + sum + "\nlauncher_sha256=nothex",
		"",
	} {
		if _, err := parseMarker([]byte(bad)); err == nil {
			t.Fatalf("accepted a bad marker: %q", bad)
		}
	}
}

func TestBackupForUpdateMovesTheWorkingCopyAndRecordsIt(t *testing.T) {
	installDir := t.TempDir()
	writeInstall(t, installDir, "1.0.0")
	undo, err := backupForUpdate(installDir, "1.0.1")
	if err != nil || undo == nil {
		t.Fatalf("backup = %v, %v", undo != nil, err)
	}
	if fileExists(filepath.Join(installDir, "app", "VERSION")) || fileExists(filepath.Join(installDir, "runtime", "node.exe")) {
		t.Fatal("the working copy should have moved into rollback\\")
	}
	m, err := readMarker(installDir)
	if err != nil {
		t.Fatal(err)
	}
	if m.From != "1.0.0" || m.To != "1.0.1" || m.LauncherSHA256 == "" {
		t.Fatalf("marker: %+v", m)
	}
	if err := verifyBackup(installDir, m); err != nil {
		t.Fatal(err)
	}
	// The launcher stays where it is (only copied), so the shortcuts keep working mid-upgrade.
	if readFile(t, filepath.Join(installDir, "Threebot.exe")) != "launcher for 1.0.0" {
		t.Fatal("the installed launcher should be copied, not moved")
	}
	// A failed replacement puts it all back.
	writeInstall(t, installDir, "9.9.9") // a partial new copy
	undo()
	if readVersion(filepath.Join(installDir, "app")) != "1.0.0" || readFile(t, filepath.Join(installDir, "runtime", "node.exe")) != "node for 1.0.0" {
		t.Fatal("undo didn't restore the working copy")
	}
	if isRealDir(rollbackDir(installDir)) {
		t.Fatal("undo should remove the rollback folder")
	}
}

func TestBackupForUpdateSkipsAFreshInstallAndKeepsABackupStillOnTrial(t *testing.T) {
	installDir := t.TempDir()
	if undo, err := backupForUpdate(installDir, "1.0.0"); err != nil || undo != nil {
		t.Fatalf("a fresh install has nothing to back up: %v %v", undo != nil, err)
	}
	if _, err := backupForUpdate(installDir, "1.0.0 & del"); err == nil {
		t.Fatal("an invalid version must be refused")
	}
	upgrade(t, installDir, "1.0.0", "1.0.1") // 1.0.1 hasn't answered yet...
	if undo, err := backupForUpdate(installDir, "1.0.2"); err != nil || undo != nil {
		t.Fatalf("keeping the trial backup moves nothing: %v %v", undo != nil, err)
	}
	m, err := readMarker(installDir)
	if err != nil {
		t.Fatal(err)
	}
	if m.From != "1.0.0" || m.To != "1.0.2" {
		t.Fatalf("...so the backup of 1.0.0 is kept for 1.0.2: %+v", m)
	}
}

func TestSettleUpdateKeepsANewVersionThatAnswers(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	g := newFake(installDir, "1.0.0", "1.0.1")
	if got := settleUpdate(installDir, home, g.ops()); got != trialPassed {
		t.Fatalf("outcome %v", got)
	}
	if isRealDir(rollbackDir(installDir)) {
		t.Fatal("a passed trial deletes the rollback copy, so disk use doesn't grow")
	}
	if readVersion(filepath.Join(installDir, "app")) != "1.0.1" || g.running != "1.0.1" {
		t.Fatal("the new version should stay installed and running")
	}
	if fileExists(filepath.Join(installDir, trialLockName)) {
		t.Fatal("the trial lock must be released")
	}
	if got := settleUpdate(installDir, home, g.ops()); got != noTrial {
		t.Fatalf("a later launch has nothing to try, got %v", got)
	}
}

func TestSettleUpdateRollsBackAVersionThatNeverAnswers(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	g := newFake(installDir, "1.0.0") // 1.0.1 is broken
	if got := settleUpdate(installDir, home, g.ops()); got != trialRolled {
		t.Fatalf("outcome %v, logs %v", got, g.logs)
	}
	if v := readVersion(filepath.Join(installDir, "app")); v != "1.0.0" {
		t.Fatalf("app is %s after the rollback", v)
	}
	if readFile(t, filepath.Join(installDir, "runtime", "node.exe")) != "node for 1.0.0" || readFile(t, filepath.Join(installDir, "Threebot.exe")) != "launcher for 1.0.0" {
		t.Fatal("Node and the launcher go back with the app")
	}
	if strings.Join(g.starts, ",") != "1.0.1,1.0.0" || g.running != "1.0.0" {
		t.Fatalf("starts %v, running %q", g.starts, g.running)
	}
	r := readRecord(t, home)
	if r.Kind != "rolledBack" || r.From != "1.0.0" || r.To != "1.0.1" || !r.Healthy || r.Reason == "" {
		t.Fatalf("record: %+v", r)
	}
	entries, _ := os.ReadDir(installDir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".failed-") || e.Name() == rollbackDirName || e.Name() == trialLockName {
			t.Fatalf("left behind after the rollback: %s", e.Name())
		}
	}
}

func TestSettleUpdateRefusesATamperedBackupAndLeavesTheNewVersion(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	if err := os.WriteFile(filepath.Join(rollbackDir(installDir), "runtime", "node.exe"), []byte("swapped"), 0o644); err != nil {
		t.Fatal(err)
	}
	g := newFake(installDir, "1.0.0")
	if got := settleUpdate(installDir, home, g.ops()); got != trialStuck {
		t.Fatalf("outcome %v", got)
	}
	if readVersion(filepath.Join(installDir, "app")) != "1.0.1" {
		t.Fatal("an unverified backup must never be swapped in")
	}
	if r := readRecord(t, home); r.Kind != "failed" || !strings.Contains(r.Reason, "SHA-256") {
		t.Fatalf("record: %+v", r)
	}
	if !isRealDir(rollbackDir(installDir)) {
		t.Fatal("the backup stays for a person to look at")
	}
}

func TestSettleUpdateRestoresAnIncompleteInstallWithoutTryingIt(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	writeInstall(t, installDir, "1.0.0")
	if _, err := backupForUpdate(installDir, "1.0.1"); err != nil {
		t.Fatal(err)
	}
	// The installer died before laying anything down.
	g := newFake(installDir, "1.0.0")
	if got := settleUpdate(installDir, home, g.ops()); got != trialRolled {
		t.Fatalf("outcome %v", got)
	}
	if strings.Join(g.starts, ",") != "1.0.0" || readVersion(filepath.Join(installDir, "app")) != "1.0.0" {
		t.Fatalf("starts %v", g.starts)
	}
}

func TestSettleUpdateDiscardsAMarkerForAnUpdateThatNeverLanded(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	writeInstall(t, installDir, "1.0.0") // the installer put the old copy back itself
	g := newFake(installDir, "1.0.0")
	if got := settleUpdate(installDir, home, g.ops()); got != noTrial {
		t.Fatalf("outcome %v", got)
	}
	if isRealDir(rollbackDir(installDir)) || len(g.starts) != 0 {
		t.Fatal("a stale marker is dropped without starting anything")
	}
}

func TestSettleUpdateWaitsForAnotherLaunchHoldingTheLock(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	lock := filepath.Join(installDir, trialLockName)
	// Held by a live process (this test's parent): wait for it.
	if err := os.WriteFile(lock, []byte(fmt.Sprintf("%d\n", os.Getppid())), 0o600); err != nil {
		t.Fatal(err)
	}
	g := newFake(installDir, "1.0.1")
	if got := settleUpdate(installDir, home, g.ops()); got != trialBusy || len(g.starts) != 0 {
		t.Fatalf("outcome %v, starts %v", got, g.starts)
	}
	// A live holder keeps it however long it takes (an installer waiting on a dialog)...
	g.now = time.Now().Add(2 * staleLockAfter)
	if got := settleUpdate(installDir, home, g.ops()); got != trialBusy {
		t.Fatalf("outcome %v: a live holder lost the lock to its age", got)
	}
	g.now = time.Now()
	// ...but a process that started after the lock was written isn't its holder (Windows reuses pids).
	old := time.Now().Add(-2 * staleLockAfter)
	if err := os.Chtimes(lock, old, old); err != nil {
		t.Fatal(err)
	}
	if got := settleUpdate(installDir, home, g.ops()); got != trialPassed {
		t.Fatalf("outcome %v", got)
	}
}

// installer.iss holds the trial lock, with Setup's pid, from before it moves the working copy aside
// until every new file is in place. A launch in between (a click on the shortcut while the progress bar
// is up) must not try, restore or clean up anything.
func TestALaunchWhileTheInstallerRunsTouchesNothing(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	if err := os.Remove(filepath.Join(installDir, "runtime", "node.exe")); err != nil { // still being copied
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(installDir, ".failed-7"), 0o755); err != nil {
		t.Fatal(err)
	}
	lock := filepath.Join(installDir, trialLockName)
	if err := os.WriteFile(lock, []byte(fmt.Sprintf("%d\r\n", os.Getppid())), 0o600); err != nil {
		t.Fatal(err)
	}
	g := newFake(installDir, "1.0.1")
	if got := settleUpdate(installDir, home, g.ops()); got != trialBusy || len(g.starts) != 0 || g.stops != 0 {
		t.Fatalf("outcome %v, starts %v, stops %d", got, g.starts, g.stops)
	}
	if !hasMarker(installDir) || !isRealDir(filepath.Join(rollbackDir(installDir), "app")) || !isRealDir(filepath.Join(installDir, ".failed-7")) {
		t.Fatal("a launch touched the folders while the installer held the lock")
	}
	// The installer finishes and lets go: the next try settles the update.
	writeInstall(t, installDir, "1.0.1")
	if err := os.Remove(lock); err != nil {
		t.Fatal(err)
	}
	if got := settleUpdate(installDir, home, g.ops()); got != trialPassed {
		t.Fatalf("outcome %v", got)
	}
	if _, err := os.Stat(lock); !os.IsNotExist(err) {
		t.Fatal("the lock is released after a trial")
	}
	// No update pending: a launch still takes and releases the lock.
	if got := settleUpdate(installDir, home, g.ops()); got != noTrial {
		t.Fatalf("outcome %v", got)
	}
	if _, err := os.Stat(lock); !os.IsNotExist(err) {
		t.Fatal("the lock is released when nothing was pending")
	}
}

func TestTheTrialLockIsReleasedOnlyByItsHolder(t *testing.T) {
	installDir := t.TempDir()
	release, err := acquireTrialLock(installDir, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	lock := filepath.Join(installDir, trialLockName)
	if readFile(t, lock) != fmt.Sprintf("%d\n", os.Getpid()) {
		t.Fatalf("lock holds %q", readFile(t, lock))
	}
	if _, err := acquireTrialLock(installDir, time.Now()); !errors.Is(err, errLockHeld) {
		t.Fatalf("a second taker got %v", err)
	}
	// Taken over meanwhile (by the installer, say): releasing ours leaves theirs alone.
	if err := os.WriteFile(lock, []byte(fmt.Sprintf("%d\r\n", os.Getppid())), 0o600); err != nil {
		t.Fatal(err)
	}
	release()
	if _, err := os.Stat(lock); err != nil {
		t.Fatal("released someone else's lock")
	}
}

func TestALaunchThatCannotCreateTheLockStartsAsUsual(t *testing.T) {
	installDir, home := filepath.Join(t.TempDir(), "not there"), t.TempDir()
	g := newFake(installDir)
	if got := settleUpdate(installDir, home, g.ops()); got != noTrial {
		t.Fatalf("outcome %v: an unwritable folder must not make every launch wait", got)
	}
}

func TestWaitForTrialLockGivesUpWhileALiveProcessHoldsIt(t *testing.T) {
	installDir := t.TempDir()
	lock := filepath.Join(installDir, trialLockName)
	if err := os.WriteFile(lock, []byte(fmt.Sprintf("%d\n", os.Getppid())), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok := waitForTrialLock(installDir, 1500*time.Millisecond); ok {
		t.Fatal("took a lock a live process holds")
	}
	go func() { time.Sleep(500 * time.Millisecond); _ = os.Remove(lock) }()
	release, ok := waitForTrialLock(installDir, 10*time.Second)
	if !ok {
		t.Fatal("didn't take the lock once it was free")
	}
	release()
}

func TestAnUnreadableMarkerIsDiscardedOnlyBesideACompleteCopy(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	marker := filepath.Join(rollbackDir(installDir), pendingFileName)
	if err := os.WriteFile(marker, []byte("from=garbage\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(installDir, "app")); err != nil {
		t.Fatal(err)
	}
	g := newFake(installDir, "1.0.1")
	if got := settleUpdate(installDir, home, g.ops()); got != noTrial || !isRealDir(rollbackDir(installDir)) {
		t.Fatalf("outcome %v; the only complete copy must stay", got)
	}
	writeInstall(t, installDir, "1.0.1")
	if got := settleUpdate(installDir, home, g.ops()); got != noTrial || isRealDir(rollbackDir(installDir)) {
		t.Fatalf("outcome %v; an untrusted backup beside a complete copy goes", got)
	}
	if !strings.Contains(strings.Join(g.logs, "\n"), "discarding a rollback copy whose marker can't be read") {
		t.Fatalf("logs %v", g.logs)
	}
}

func TestAMarkerWithABOMInTheVersionStillParses(t *testing.T) {
	sum := strings.Repeat("cd", 32)
	m, err := parseMarker([]byte("from=\ufeff0.1.55\r\nto=0.1.56\r\nnode_sha256=" + sum + "\r\n"))
	if err != nil || m.From != "0.1.55" {
		t.Fatalf("%+v %v", m, err)
	}
}

func TestATrialLockLeftByAProcessThatIsGoneIsTakenOverAtOnce(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("processAlive is Windows-only")
	}
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	gone := exec.Command("cmd", "/c", "exit 0")
	if err := gone.Run(); err != nil {
		t.Fatal(err)
	}
	if processAlive(gone.Process.Pid) {
		t.Skip("the pid was reused already")
	}
	if !processAlive(os.Getpid()) {
		t.Fatal("this process is alive")
	}
	if err := os.WriteFile(filepath.Join(installDir, trialLockName), []byte(fmt.Sprintf("%d\n", gone.Process.Pid)), 0o600); err != nil {
		t.Fatal(err)
	}
	g := newFake(installDir, "1.0.1")
	if got := settleUpdate(installDir, home, g.ops()); got != trialPassed {
		t.Fatalf("outcome %v", got)
	}
}

func TestCleanupLeftoversOnlyRemovesItsOwnFolders(t *testing.T) {
	installDir := t.TempDir()
	for _, name := range []string{".failed-123", ".failed-abc"} {
		if err := os.MkdirAll(filepath.Join(installDir, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(rollbackDir(installDir), "app"), 0o755); err != nil { // no marker
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "precious.txt"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		link := filepath.Join(installDir, ".failed-456")
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, outside).CombinedOutput(); err != nil {
			t.Fatalf("mklink: %v %s", err, out)
		}
	} else if err := os.Symlink(outside, filepath.Join(installDir, ".failed-456")); err != nil {
		t.Fatal(err)
	}
	// Without a complete install beside them nothing is touched: they may hold the only working copy,
	// or this isn't an install folder at all (a Threebot.exe copied to the Desktop).
	cleanupLeftovers(installDir, time.Now())
	if !isRealDir(filepath.Join(installDir, ".failed-123")) || !isRealDir(rollbackDir(installDir)) {
		t.Fatal("cleanup ran without a complete install")
	}
	writeInstall(t, installDir, "1.0.0")
	cleanupLeftovers(installDir, time.Now())
	for name, want := range map[string]bool{".failed-123": false, ".failed-abc": true, "app": true, rollbackDirName: false} {
		if _, err := os.Lstat(filepath.Join(installDir, name)); (err == nil) != want {
			t.Fatalf("%s present = %v, want %v", name, err == nil, want)
		}
	}
	if readFile(t, filepath.Join(outside, "precious.txt")) != "keep" {
		t.Fatal("cleanup followed a junction out of the install folder")
	}
}

func TestABackupBeingBuiltIsLeftAloneAndTheLaunchWaits(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	writeInstall(t, installDir, "1.0.0")
	dir := rollbackDir(installDir)
	if err := os.MkdirAll(filepath.Join(dir, "app"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, inProgressName), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	g := newFake(installDir, "1.0.0")
	if got := settleUpdate(installDir, home, g.ops()); got != trialBusy || !isRealDir(dir) || len(g.starts) != 0 {
		t.Fatalf("outcome %v, starts %v, backup kept %v", got, g.starts, isRealDir(dir))
	}
	// An installer that died long ago: its abandoned folder is cleaned up.
	old := time.Now().Add(-2 * inProgressFresh)
	if err := os.Chtimes(filepath.Join(dir, inProgressName), old, old); err != nil {
		t.Fatal(err)
	}
	if got := settleUpdate(installDir, home, g.ops()); got != noTrial || isRealDir(dir) {
		t.Fatalf("outcome %v, backup kept %v", got, isRealDir(dir))
	}
}

func TestARestoreCutOffHalfwayResumes(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	m, err := readMarker(installDir)
	if err != nil {
		t.Fatal(err)
	}
	// The PC shut down after the app was put back but before the runtime was.
	dir := rollbackDir(installDir)
	failed := filepath.Join(installDir, ".failed-1")
	for _, step := range [][2]string{
		{filepath.Join(installDir, "app"), filepath.Join(failed, "app")},
		{filepath.Join(dir, "app"), filepath.Join(installDir, "app")},
		{filepath.Join(installDir, "runtime"), filepath.Join(failed, "runtime")},
	} {
		if err := os.MkdirAll(filepath.Dir(step[1]), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(step[0], step[1]); err != nil {
			t.Fatal(err)
		}
	}
	g := newFake(installDir, "1.0.0")
	if got := settleUpdate(installDir, home, g.ops()); got != trialRolled {
		t.Fatalf("outcome %v, logs %v", got, g.logs)
	}
	if readVersion(filepath.Join(installDir, "app")) != "1.0.0" || verifyNode(t, installDir, m) != nil || g.running != "1.0.0" {
		t.Fatal("the restore should have finished")
	}
}

// Cut off a moment earlier: the old app is back, but the failed version's Node is still in place.
// That copy looks complete and names the old version, yet it must be finished, not taken as is.
func TestARollbackCutOffBeforeTheRuntimeMovedIsFinished(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	m, err := readMarker(installDir)
	if err != nil {
		t.Fatal(err)
	}
	failed := filepath.Join(installDir, ".failed-1")
	if err := os.MkdirAll(failed, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, step := range [][2]string{
		{filepath.Join(installDir, "app"), filepath.Join(failed, "app")},
		{filepath.Join(rollbackDir(installDir), "app"), filepath.Join(installDir, "app")},
	} {
		if err := os.Rename(step[0], step[1]); err != nil {
			t.Fatal(err)
		}
	}
	if !completeCopy(installDir) || readVersion(filepath.Join(installDir, "app")) != "1.0.0" {
		t.Fatal("setup: the mixed copy should look complete")
	}
	g := newFake(installDir, "1.0.0")
	if got := settleUpdate(installDir, home, g.ops()); got != trialRolled {
		t.Fatalf("outcome %v, logs %v", got, g.logs)
	}
	if verifyNode(t, installDir, m) != nil || hasMarker(installDir) || g.running != "1.0.0" {
		t.Fatal("the old Node should be back and the rollback finished")
	}
}

func TestALockNamingNoPidIsTakenOverOnceItIsOld(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1")
	lock := filepath.Join(installDir, trialLockName)
	if err := os.WriteFile(lock, nil, 0o600); err != nil { // a launch died right after creating it
		t.Fatal(err)
	}
	g := newFake(installDir, "1.0.1")
	if got := settleUpdate(installDir, home, g.ops()); got != trialBusy {
		t.Fatalf("outcome %v: a fresh lock may be about to get its pid", got)
	}
	g.now = time.Now().Add(2 * pidlessLockAfter)
	if got := settleUpdate(installDir, home, g.ops()); got != trialPassed {
		t.Fatalf("outcome %v", got)
	}
}

func verifyNode(t *testing.T, installDir string, m updateMarker) error {
	t.Helper()
	return matches(installDir, "runtime", m)
}

func TestALaterVersionInstalledOverAKeptBackupIsTheOneOnTrial(t *testing.T) {
	installDir, home := t.TempDir(), t.TempDir()
	upgrade(t, installDir, "1.0.0", "1.0.1") // 1.0.1 never got its trial...
	writeInstall(t, installDir, "1.0.2")     // ...and 1.0.2 went over it, keeping the marker as it was
	g := newFake(installDir, "1.0.0", "1.0.2")
	if got := settleUpdate(installDir, home, g.ops()); got != trialPassed || g.running != "1.0.2" {
		t.Fatalf("outcome %v, running %q, logs %v", got, g.running, g.logs)
	}
	if r := readRecord(t, home); r.Kind != "updated" || r.To != "1.0.2" || r.From != "1.0.0" {
		t.Fatalf("record %+v", r)
	}
}

func TestHealthVersionReadsTheVersionTheGatewayAnswersAs(t *testing.T) {
	answer := `{"ok":true,"version":"1.0.1"}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/health" {
			http.NotFound(w, r)
			return
		}
		fmt.Fprint(w, answer)
	}))
	defer server.Close()
	saved := appURL
	appURL = server.URL + "/"
	defer func() { appURL = saved }()

	if v, ok := healthVersion(time.Second); !ok || v != "1.0.1" {
		t.Fatalf("got %q %v", v, ok)
	}
	if !waitHealthyVersion("1.0.1", 2*time.Second) {
		t.Fatal("the matching version should count")
	}
	if waitHealthyVersion("1.0.0", 1200*time.Millisecond) {
		t.Fatal("a gateway answering as another version is not the one on trial")
	}
	answer = "not json"
	if v, ok := healthVersion(time.Second); !ok || v != "" {
		t.Fatalf("an older gateway's plain answer is healthy with no version, got %q %v", v, ok)
	}
}

func TestUpdateLogAppendsInTheGatewayFormat(t *testing.T) {
	home := t.TempDir()
	at := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	log := updateLog(home, func() time.Time { return at })
	log("Windows update: trying 1.0.1")
	log("Windows update: 1.0.1 is running")
	got := readFile(t, filepath.Join(home, "logs", "update.log"))
	want := "2026-12-14T10:00:00.000Z Windows update: trying 1.0.1\n2026-12-14T10:00:00.000Z Windows update: 1.0.1 is running\n"
	if got != want {
		t.Fatalf("log:\n%s", got)
	}
}

func TestPrepareBacksUpTheInstalledCopyBeforeABundleReplacesIt(t *testing.T) {
	root, installDir, home := t.TempDir(), t.TempDir(), t.TempDir()
	writeInstall(t, installDir, "1.0.0")
	writeInstall(t, root, "1.0.1") // the bundle being run
	appDir, _, err := prepare(root, installDir, home)
	if err != nil {
		t.Fatal(err)
	}
	if readVersion(appDir) != "1.0.1" {
		t.Fatalf("installed %s", readVersion(appDir))
	}
	m, err := readMarker(installDir)
	if err != nil {
		t.Fatal(err)
	}
	if m.From != "1.0.0" || m.To != "1.0.1" || verifyBackup(installDir, m) != nil {
		t.Fatalf("marker %+v", m)
	}
	// The trial then decides: here 1.0.1 never answers, so 1.0.0 comes back.
	g := newFake(installDir, "1.0.0")
	if got := settleUpdate(filepath.Dir(appDir), home, g.ops()); got != trialRolled || readVersion(appDir) != "1.0.0" {
		t.Fatalf("outcome %v, app %s", got, readVersion(appDir))
	}
}
