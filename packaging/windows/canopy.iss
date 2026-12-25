; Canopy-Server Windows 安装包脚本（Inno Setup 6）。
; 由 .github/workflows/release.yml 在打 tag 时编译：
;   ISCC.exe /DAppVersion=1.0.0 packaging\windows\canopy.iss
; 要求 dist\portable\ 里已经装配好便携版目录（src/package.json/scripts/runtime 等）。
#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#define AppName "Canopy Server"
#define AppPublisher "Minecraftmc22"
#define AppUrl "https://github.com/minecraftmc22/Canopy-Server"
#define AppExeName "scripts\start.bat"

[Setup]
AppId={{A9E4C7D2-6B3F-4C1E-9B7A-2D8F5E1C4A63}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppUrl}
AppSupportURL={#AppUrl}
AppUpdatesURL={#AppUrl}/releases
DefaultDirName={autopf}\Canopy Server
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
LicenseFile=..\..\LICENSE
InfoBeforeFile=
OutputDir=..\..\dist
OutputBaseFilename=canopy-server-{#AppVersion}-win-setup
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
UninstallDisplayName={#AppName} {#AppVersion}
UninstallDisplayIcon={app}\{#AppExeName}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式 / Create desktop shortcut"; GroupDescription: "附加任务 / Additional tasks:"

[Files]
Source: "..\..\dist\portable\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\scripts\start.bat"; WorkingDir: "{app}"; Comment: "启动 Canopy Server"
Name: "{autoprograms}\{#AppName} 管理面板"; Filename: "{app}\scripts\open-admin.bat"; WorkingDir: "{app}"; Comment: "在浏览器打开管理面板"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\scripts\start.bat"; WorkingDir: "{app}"; Comment: "启动 Canopy Server"; Tasks: desktopicon

[Run]
Filename: "{app}\scripts\start.bat"; Description: "立即启动 Canopy Server"; Flags: shellexec nowait skipifsilent postinstall
