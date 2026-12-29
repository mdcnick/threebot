; The one-click installer: Threebot-Setup-<version>.exe, built by windows\build-installer.ps1.
; It installs the portable bundle per user into %LOCALAPPDATA%\Programs\Threebot, the same folder
; Threebot.exe installs itself into, so the installer and the portable bundle upgrade each other.
#define MyAppName "Threebot"
#ifndef MyAppVersion
  #define MyAppVersion "0.0.0"
#endif
#define MyAppPublisher "Threebot Authors"
#define MyAppURL "https://github.com/swk-tools/threebot"
#define MyAppExeName "Threebot.exe"
#ifndef MySourceDir
  #define MySourceDir "..\dist\windows\Threebot-" + MyAppVersion + "-win64"
#endif

[Setup]
; Threebot's own id: it identifies the install for upgrades and Apps & Features, so never change it.
AppId={{AC75C8E7-0AD0-422E-99B0-FC6BB27A1A5B}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
AppUpdatesURL={#MyAppURL}
DefaultDirName={localappdata}\Programs\{#MyAppName}
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputBaseFilename=Threebot-Setup-{#MyAppVersion}
SetupIconFile={#MySourceDir}\threebot.ico
UninstallDisplayIcon={app}\threebot.ico
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
; One Setup at a time: each holds the update lock (see TakeTrialLock) for the whole install.
SetupMutex=ThreebotSetup-AC75C8E7

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; Replace the app and Node instead of overlaying them: a file the new version dropped (a stale
; package left in server\node_modules) must not linger and shadow its replacement. On an upgrade
; PrepareRollback has already moved the working copy into {app}\rollback, so these only remove
; what a kept backup (an update still on trial) leaves behind.
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\runtime"

[Files]
Source: "{#MySourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; Threebot.exe rewrites the Start Menu and Startup shortcuts on every run, so they are always made.
Name: "{userprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\threebot.ico"; AppUserModelID: "{#MyAppName}"
Name: "{userstartup}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--background"; WorkingDir: "{app}"; IconFilename: "{app}\threebot.ico"; Comment: "{#MyAppName} gateway"
Name: "{userdesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\threebot.ico"; AppUserModelID: "{#MyAppName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
; A silent upgrade stopped the gateway: start it again without opening a window.
Filename: "{app}\{#MyAppExeName}"; Parameters: "--background"; Flags: nowait; Check: WizardSilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\runtime"
; The rollback copy of the previous version and what a rollback left behind (windows\launcher\rollback.go).
Type: filesandordirs; Name: "{app}\rollback"
Type: filesandordirs; Name: "{app}\.failed-*"
Type: files; Name: "{app}\.update-trial.lock"
Type: files; Name: "{app}\Threebot.exe"
Type: files; Name: "{app}\threebot.ico"
; Threebot.exe writes these itself too, so the uninstaller may not have a record of them.
Type: files; Name: "{userprograms}\{#MyAppName}.lnk"
Type: files; Name: "{userstartup}\{#MyAppName}.lnk"

[Code]
function ThreebotHome(): String;
begin
  Result := GetEnv('THREEBOT_HOME');
  if Result = '' then
    Result := ExpandConstant('{%USERPROFILE}\.threebot');
end;

// The gateway runs node.exe from {app}\runtime and holds the app's files: stop it the way
// Threebot.exe does (its pid file), so an upgrade replaces them and the new version starts. The
// image filter keeps a stale pid that Windows gave to another program from killing that program.
procedure StopGateway();
var
  PidFile: String;
  Pid: AnsiString;
  ResultCode: Integer;
begin
  PidFile := ThreebotHome() + '\gateway.pid';
  if not LoadStringFromFile(PidFile, Pid) then
    Exit;
  if StrToIntDef(Trim(String(Pid)), 0) > 0 then
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /FI "PID eq ' + Trim(String(Pid)) + '" /FI "IMAGENAME eq node.exe"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  DeleteFile(PidFile);
  Sleep(700);
end;

// ---------- rollback (the launcher side is windows\launcher\rollback.go) ----------
//
// Before an upgrade replaces {app}\app and {app}\runtime, the copy that works moves into
// {app}\rollback with a marker naming its version and the SHA-256 of its node.exe and Threebot.exe.
// The next launch keeps the new version only once its gateway answers; otherwise it checks the
// backup against the marker and puts it back. If this setup itself fails, DeinitializeSetup puts
// the backup back at once.

var
  BackupAvailable: Boolean;
  InstallSucceeded: Boolean;
  HoldsTrialLock: Boolean;

function GetCurrentProcessId: Cardinal; external 'GetCurrentProcessId@kernel32.dll stdcall';

function TrialLockFile(): String;
begin
  Result := ExpandConstant('{app}\.update-trial.lock');
end;

// Whether a running Threebot.exe holds {app}\.update-trial.lock (rollback.go writes its pid there).
// A lock whose writer is gone, or was a Setup that died, doesn't count.
function TrialLockHeld(): Boolean;
var
  Pid: AnsiString;
  N, ResultCode: Integer;
begin
  Result := False;
  if not FileExists(TrialLockFile()) then
    Exit;
  Result := True;
  if not LoadStringFromFile(TrialLockFile(), Pid) then
    Exit;
  N := StrToIntDef(Trim(String(Pid)), 0);
  Result := N > 0; // a launch writes its pid as it creates the lock: none means it died in between
  if not Result then
    Exit;
  // find exits with 0 only when tasklist lists a Threebot.exe with that pid (Windows' own find, not Git's).
  if Exec(ExpandConstant('{cmd}'), '/D /C ' + ExpandConstant('{sys}') + '\tasklist.exe /NH /FI "PID eq ' + IntToStr(N) + '" /FI "IMAGENAME eq Threebot.exe" | ' + ExpandConstant('{sys}') + '\find.exe /I "Threebot.exe" >nul', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Result := ResultCode = 0;
end;

// Threebot.exe holds the lock while it tries an update or puts the old version back (rollback.go
// acquireTrialLock). Wait for that to finish, then hold the lock with this Setup's pid until every
// file is in place: a launch in between (a click on the shortcut while the progress bar is up) waits
// instead of trying, restoring or cleaning up half-copied folders. False if it is still held.
function TakeTrialLock(): Boolean;
var
  Waited: Integer;
begin
  Result := True;
  if HoldsTrialLock then
    Exit; // PrepareToInstall again, after Back
  Waited := 0;
  while TrialLockHeld() and (Waited < 300) do
  begin
    Sleep(1000);
    Waited := Waited + 1;
  end;
  if TrialLockHeld() then
  begin
    Log('Rollback: Threebot.exe still holds the update lock after 5 minutes');
    Result := False;
    Exit;
  end;
  ForceDirectories(ExpandConstant('{app}'));
  HoldsTrialLock := SaveStringToFile(TrialLockFile(), IntToStr(GetCurrentProcessId()) + #13#10, False);
end;

procedure ReleaseTrialLock();
var
  S: AnsiString;
begin
  // Only our own lock: never one a launch took after a takeover.
  if HoldsTrialLock and LoadStringFromFile(TrialLockFile(), S) and (Trim(String(S)) = IntToStr(GetCurrentProcessId())) then
    DeleteFile(TrialLockFile());
  HoldsTrialLock := False;
end;

function ReadAppVersion(Dir: String): String;
var
  S: AnsiString;
begin
  Result := '';
  if LoadStringFromFile(Dir + '\VERSION', S) then
    Result := Trim(String(S));
end;

function CompleteCopy(Dir: String): Boolean;
begin
  Result := (ReadAppVersion(Dir + '\app') <> '') and FileExists(Dir + '\app\server\cli.mjs') and FileExists(Dir + '\runtime\node.exe');
end;

function SafeSHA256(FileName: String): String;
begin
  Result := '';
  if not FileExists(FileName) then
    Exit;
  try
    Result := Lowercase(GetSHA256OfFile(FileName));
  except
    Result := '';
  end;
end;

// A folder can stay locked for a moment after the gateway is stopped (antivirus, the indexer).
function RenameWithRetry(OldName, NewName: String): Boolean;
var
  Attempt: Integer;
begin
  Result := RenameFile(OldName, NewName);
  Attempt := 0;
  while (not Result) and (Attempt < 10) do
  begin
    Sleep(300);
    Result := RenameFile(OldName, NewName);
    Attempt := Attempt + 1;
  end;
end;

// Writes {app}\rollback\pending, through a temporary file so a reader never sees half of it.
function WriteRollbackMarker(Backup: String): Boolean;
var
  Text, NodeSum, LauncherSum: String;
begin
  Result := False;
  NodeSum := SafeSHA256(Backup + '\runtime\node.exe');
  if NodeSum = '' then
    Exit;
  LauncherSum := SafeSHA256(Backup + '\Threebot.exe');
  Text := 'from=' + ReadAppVersion(Backup + '\app') + #13#10 + 'to={#MyAppVersion}' + #13#10 + 'node_sha256=' + NodeSum + #13#10;
  if LauncherSum <> '' then
    Text := Text + 'launcher_sha256=' + LauncherSum + #13#10;
  DeleteFile(Backup + '\pending.tmp');
  if not SaveStringToFile(Backup + '\pending.tmp', Text, False) then
    Exit;
  DeleteFile(Backup + '\pending');
  Result := RenameFile(Backup + '\pending.tmp', Backup + '\pending');
end;

// Puts back the parts of {app}\rollback that {app} is missing: a restore Threebot.exe was cut off in
// (rollback.go restoreBackup), or a backup an earlier Setup couldn't finish. Whatever sits in their
// place is moved aside to .failed-<pid> (Threebot.exe clears those), never deleted. True once the
// backup holds neither part.
function PutBackupBack(App, Backup: String): Boolean;
var
  Part, Aside: String;
  I: Integer;
begin
  Aside := App + '\.failed-' + IntToStr(GetCurrentProcessId());
  for I := 0 to 1 do
  begin
    if I = 0 then
      Part := 'app'
    else
      Part := 'runtime';
    if DirExists(Backup + '\' + Part) then
    begin
      if DirExists(App + '\' + Part) then
      begin
        ForceDirectories(Aside);
        RenameWithRetry(App + '\' + Part, Aside + '\' + Part);
      end;
      if (not RenameWithRetry(Backup + '\' + Part, App + '\' + Part)) and DirExists(Aside + '\' + Part) then
        RenameWithRetry(Aside + '\' + Part, App + '\' + Part);
    end;
  end;
  if FileExists(Backup + '\Threebot.exe') then
    FileCopy(Backup + '\Threebot.exe', App + '\Threebot.exe', False);
  Result := (not DirExists(Backup + '\app')) and (not DirExists(Backup + '\runtime'));
end;

procedure PrepareRollback();
var
  App, Backup: String;
begin
  App := ExpandConstant('{app}');
  Backup := App + '\rollback';
  // An update still on trial keeps the backup (and the marker, hashes and all) it was taken against:
  // that version is the last one known to start, while the copy installed now never answered yet.
  // Threebot.exe tries whatever version is installed, so the marker needs no change.
  if FileExists(Backup + '\pending') and CompleteCopy(Backup) then
  begin
    BackupAvailable := True;
    Exit;
  end;
  // The backup holds the only copy of what {app} is missing: put it back before anything is deleted.
  // So does a restore cut off halfway (rollback.go moves one part at a time): the marker and exactly
  // one part are left, and {app} holds the failed version's copy of that part, complete or not.
  // Otherwise a partial backup beside a complete copy is of no use, and goes.
  if (DirExists(Backup + '\app') or DirExists(Backup + '\runtime')) and ((not CompleteCopy(App)) or
     (FileExists(Backup + '\pending') and (DirExists(Backup + '\app') <> DirExists(Backup + '\runtime')))) then
  begin
    if not PutBackupBack(App, Backup) then
    begin
      Log('Rollback: could not put an earlier backup back; leaving it in ' + Backup);
      Exit;
    end;
    Log('Rollback: put back what this copy was missing from an earlier backup');
  end;
  DelTree(Backup, True, True, True);
  if not CompleteCopy(App) then
    Exit; // a first install: nothing that worked to go back to
  if not ForceDirectories(Backup) then
    Exit;
  // While this exists a launch leaves the half-made backup alone (rollback.go backupInProgress).
  SaveStringToFile(Backup + '\.in-progress', 'backing up', False);
  if not RenameWithRetry(App + '\app', Backup + '\app') then
  begin
    Log('Rollback: could not move the installed app aside; upgrading without a rollback copy');
    DelTree(Backup, True, True, True);
    Exit;
  end;
  if not RenameWithRetry(App + '\runtime', Backup + '\runtime') then
  begin
    Log('Rollback: could not move the installed runtime aside; upgrading without a rollback copy');
    // Only drop the backup once the app is back where it was: otherwise it is the only copy.
    if RenameWithRetry(Backup + '\app', App + '\app') then
      DelTree(Backup, True, True, True)
    else
    begin
      Log('Rollback: could not move the app back either; it stays in ' + Backup);
      DeleteFile(Backup + '\.in-progress'); // nothing is being built any more
    end;
    Exit;
  end;
  if FileExists(App + '\Threebot.exe') then
    FileCopy(App + '\Threebot.exe', Backup + '\Threebot.exe', False);
  BackupAvailable := True;
  if not WriteRollbackMarker(Backup) then
    Log('Rollback: could not write the marker; the launcher will not trust this backup');
  DeleteFile(Backup + '\.in-progress');
end;

// The upgrade failed or was cancelled after PrepareRollback, leaving no complete copy in {app}: put
// the backup back now and start it, instead of waiting for a launch that has nothing to run.
procedure RestoreRollback();
var
  App, Backup: String;
  ResultCode: Integer;
begin
  App := ExpandConstant('{app}');
  Backup := App + '\rollback';
  if not CompleteCopy(Backup) then
    Exit;
  DelTree(App + '\app', True, True, True);
  DelTree(App + '\runtime', True, True, True);
  // The backup is deleted only once both folders are back.
  if not RenameWithRetry(Backup + '\app', App + '\app') then
    Exit;
  if not RenameWithRetry(Backup + '\runtime', App + '\runtime') then
    Exit;
  if FileExists(Backup + '\Threebot.exe') then
    FileCopy(Backup + '\Threebot.exe', App + '\Threebot.exe', False);
  DelTree(Backup, True, True, True);
  Log('Rollback: the upgrade did not finish; restored the previous version');
  ReleaseTrialLock(); // the launch below takes it
  if FileExists(App + '\Threebot.exe') then
    Exec(App + '\Threebot.exe', '--background', App, SW_HIDE, ewNoWait, ResultCode);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not TakeTrialLock() then
  begin
    Result := 'Threebot is still trying or rolling back an earlier update. Wait a few minutes, then run Setup again.';
    Exit;
  end;
  StopGateway();
  PrepareRollback();
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    InstallSucceeded := True;
    ReleaseTrialLock(); // every file is in place: the next launch tries the new version
  end;
end;

procedure DeinitializeSetup();
begin
  // Inno Setup has already undone its own file copies; a complete copy left in place is never replaced.
  if BackupAvailable and not InstallSucceeded and not CompleteCopy(ExpandConstant('{app}')) then
    RestoreRollback();
  ReleaseTrialLock();
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    StopGateway();
end;
