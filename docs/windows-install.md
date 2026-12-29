# Install Interceptor on Windows

Interceptor for Windows comes in two signed installers: Browser-only (`Interceptor-Browser-X.Y.Z-windows-<arch>.exe`) and Full (`Interceptor-Full-X.Y.Z-windows-<arch>.exe`), which adds the native desktop provider for `interceptor desktop` and automatic updates. **Browser-only x64** supports Windows 10 22H2 (Build 19045) and Windows 11; **Full x64** supports Windows 10 22H2 or Windows 11 24H2 (Build 26100)+, but not Windows 11 builds 22000–26099. **ARM64** requires Windows 11 24H2+ for either edition. All install for the current user without elevation and support one active interactive user per machine. The Windows 10 x64 native provider and external-location MSIX identity mechanism were tested separately; the real publisher-signed Full installer lifecycle has **not** been validated.

## Install

One command does steps 1 to 3 for the latest release, checks the signature first, and adds the agent skills and the MCP server (in PowerShell):

```powershell
irm https://raw.githubusercontent.com/Hacker-Valley-Media/Interceptor/main/scripts/get-interceptor.ps1 | iex
```

To do it by hand:

1. Download the architecture-matched `Interceptor-Full-X.Y.Z-windows-x64.exe` or `Interceptor-Browser-X.Y.Z-windows-x64.exe` (ARM64: matching `-arm64.exe`) from the matching GitHub release. Full includes native desktop actions; on Windows 11 x64 it requires 24H2 (Build 26100)+. On Windows 11 builds 22000–26099, select Browser-only instead.
2. Verify that Windows reports the publisher as **Hacker Valley Media**. Do not continue with an unsigned or differently signed production artifact.
3. Run Setup. New installs use `%LOCALAPPDATA%\Programs\Interceptor`; upgrades and repairs preserve the existing same-product directory.
4. Install the Interceptor extension, either way. Both copies share one extension ID and work the same:
   - **Chrome Web Store** (Chrome, Brave, Edge): https://chromewebstore.google.com/detail/interceptor/gomcpnagjjlhehnkoobkjgnkbleiooed. Edge installs it after you allow extensions from other stores; a Microsoft Edge Add-ons listing is not published yet.
   - **Unpacked copy** (developer path, same version as the installed CLI): Setup drops it at `%LOCALAPPDATA%\Programs\Interceptor\extension`; open your browser's extensions page (`chrome://extensions`, `brave://extensions`, or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select that folder.

   Setup never changes a browser profile or loads the extension without consent. It only stages the files.
5. Open a new terminal and run:

   ```powershell
   interceptor init --verbose
   interceptor status
   ```

`status` reports `mode: full` or `mode: browser-only`, depending on the edition. The daemon starts only when a CLI or approved browser-extension request needs it.

Optional AI skills are bundled but not linked automatically. Click the Interceptor icon in Chrome or Brave and press **Add what is missing** to add the skills and the MCP server to the AI apps on this computer, or run:

```powershell
interceptor skills adopt
```

## Silent install

Use an absolute, current-user-writable log path:

```powershell
& .\Interceptor-Browser-X.Y.Z-windows-arm64.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART "/LOG=$env:TEMP\interceptor-setup.log"
```

Use `/SILENT` instead of `/VERYSILENT` for progress UI. Silent setup opens no browser, URL, or terminal and returns nonzero on failure. No supported path requests a reboot.

## Repair, update, and downgrade

Run the same signed version to repair, or a newer architecture-matched installer to update. Downgrades are refused. A Full install updates the way Sparkle updates a Mac: once a day its provider checks `https://updates.hackervalley.media/windows/latest.json`, and a newer release opens the **Interceptor Software Update** window with the release notes and **Skip This Version**, **Remind Me Later**, and **Install Update**. Nothing downloads until you click Install Update; the installer must match the signed feed and carry the Hacker Valley Media Authenticode signature, then **Install and Relaunch** runs it and Interceptor restarts. `interceptor update` checks now; `setx INTERCEPTOR_AUTO_UPDATE off`, then sign out and back in, stops the daily checks. The update folder is `%LOCALAPPDATA%\Interceptor\Updates`, and uninstall removes it. Windows ARM64 users should use the ARM64 package even if an older x64 build was previously installed under emulation.

## Uninstall

Use **Settings → Apps → Installed apps → Interceptor (Browser-Only) → Uninstall**, or run the installed uninstaller. Silent uninstall uses Inno Setup's standard switches:

```powershell
& "$env:LOCALAPPDATA\Programs\Interceptor\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART "/LOG=$env:TEMP\interceptor-uninstall.log"
```

Uninstall removes only installer-owned PATH/native-host state and owned skill links. It preserves browser extensions, browser data, user data, foreign registry values, unrelated PATH tokens, and real/foreign skill directories.

## Troubleshooting

- **Command not found:** open a new terminal, then run the executable directly from the install directory once to confirm the install.
- **Unknown command or stale behavior:** run `where.exe interceptor`. If another copy resolves before `%LOCALAPPDATA%\Programs\Interceptor` (for example a leftover development install), remove that earlier PATH entry; the installer never edits PATH entries it does not own.
- **Interceptor gone after the browser restarts:** run `interceptor diagnose extension`. A profile that loaded the unpacked copy from an installer before 1.0.1 keeps an entry for the old extension ID on `%LOCALAPPDATA%\Programs\Interceptor\extension`, and the browser then loads nothing from that folder. The report lists each affected profile with the exact steps (load `%LOCALAPPDATA%\Programs\Interceptor\extension-legacy`, then reload or remove the old card). Setup and updates run the same check and show a dialog when they find one.
- **Extension not connected:** confirm the extension is installed (from the Chrome Web Store, or **Load unpacked** from `%LOCALAPPDATA%\Programs\Interceptor\extension`) and enabled, then run `interceptor init --verbose`. `interceptor diagnose` names the connected copy (store or unpacked) and its version.
- **Install/upgrade in progress:** wait for Setup to finish. If Setup was interrupted, rerun the same signed installer so its pending transaction can recover.
- **Ports 19221/19222 already in use:** Interceptor v1 supports one active interactive Windows user. Stop the other Interceptor/development instance; Setup never terminates an unidentified process.
- **Legacy administrator preview detected:** remove that copy from Installed apps with an administrator account, then rerun the per-user installer.
- **Logs:** pass `/LOG=<absolute-path>` to Setup or uninstall. Logs intentionally omit daemon shutdown tokens, signing credentials, browser data, and unrelated registry/PATH contents.

Windows does not provide `interceptor macos *`. Use the macOS Full package for native macOS computer-use commands.
