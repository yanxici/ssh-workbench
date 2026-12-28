<div align="center">
  <img src="build/icon.png" width="88" height="88" alt="Portix icon">
  <h1>Portix</h1>
  <p><strong>A focused, zero-telemetry SSH and serial workbench for Windows</strong></p>
  <p><code>Electron 45</code> · <code>React 19</code> · <code>xterm.js 6</code> · <code>Tailwind CSS 4</code> · <code>Vite 7</code></p>
  <p><a href="README.md">简体中文</a> · <strong>English</strong></p>
  <p>
    <a href="https://github.com/yanxici/ssh-workbench/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/yanxici/ssh-workbench?style=flat-square&color=34d399&label=release"></a>
    <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D4?style=flat-square">
    <img alt="Electron 45" src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white">
    <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square">
  </p>
</div>

<p align="center">
  <img src="docs/ui/overview.png" alt="Portix workspace with connections, terminal, and command rail" width="960">
</p>

Portix is a Windows desktop SSH and serial workbench built for embedded engineers, field operations, and SREs. It keeps an interactive terminal, SFTP / ShellFS file tree, serial flashing, built-in TFTP, port forwarding, and one-click diagnostics in the same session, without external tools and without telemetry.

Portix v2.10.2 ships as an NSIS installer, a single-file portable exe, and a zip bundle. Credentials and key passphrases are encrypted with the OS keystore; in-app auto-update is available only in the NSIS installer.

Current: **v2.10.2** · [Changelog](./CHANGELOG.md)

> [!NOTE]
> **Naming.** Since v2.5.1 the product is **Portix** in the window title, icon, and `Portix.exe`. Installer filenames, repository identifiers, and the local data folder keep the `ssh-workbench` name so updates and existing data remain compatible.

<p align="center">
  <a href="#why-portix">Why Portix</a> ·
  <a href="#features">Features</a> ·
  <a href="#demos">Demos</a> ·
  <a href="#download">Download</a> ·
  <a href="#recent-updates">Updates</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#build-from-source">Build</a> ·
  <a href="#privacy-and-security">Privacy</a> ·
  <a href="#known-limitations">Limitations</a>
</p>

## Why Portix

- **One window for the whole field workflow.** SSH terminals, serial consoles, SFTP / ShellFS, ZMODEM / trzsz, port forwarding, firmware upgrades, and diagnostic reports live in one workspace instead of MobaXterm, a serial tool, a TFTP server, and File Explorer.
- **A Rust core on the hot paths.** A `portix-core` / `portix-napi` Node-API module ships with the app, so users need no local Rust toolchain. ZMODEM framing, Windows serial hotplug, gzip streaming, ZIP packing, directory walks, log indexing, and subnet scanning run in Rust, keeping large transfers, terminal output, and bulk file operations responsive.
- **Built for BusyBox and stubborn hardware.** If `sftp-server` is missing, Portix falls back to a POSIX shell. Serial baud rates can change without reconnecting. A 250 ms burst covers U-Boot's two-second window. DTR auto-reset is off by default so plugging in a board does not reboot it.
- **Zero telemetry, enforced.** No analytics SDK, no crash uploader, no account. `npm run verify:privacy` turns the claim into a build assertion. Credentials go through the OS keystore; error logs stay local.
- **Dense, but calm.** Pure white / black surfaces with jade accents, four themes with light and dark variants, resizable sidebar and command rail, and a UI that still reads clearly with 2,900+ connections. Simplified Chinese and English switch live.

## Features

| Area | What you get |
| --- | --- |
| **Connections and terminal** | Groups, tags, colors; password / private key (PEM, OpenSSH, PuTTY `.ppk`) / SSH Agent / keyboard-interactive; ProxyJump, SOCKS5, HTTP CONNECT; multi-tab terminal, search, rebindable shortcuts, ZMODEM and trzsz |
| **Serial and flashing** | USB-to-serial; baud rate, data bits, parity, stop bits, flow control, line ending, and UTF-8 / GBK / GB18030 encoding; live baud switching, BREAK, dual-format recording; U-Boot auto-burst, built-in RFC 1350 TFTP, 7628 preset |
| **Files and transfer** | SFTP tree, automatic ShellFS fallback, terminal `cd` following, remote edit with `.bak`, dual-pane transfer, folder upload, pause / resume / cancel queue, local / remote / dynamic SOCKS5 forwarding |
| **Rust native core** | A `portix-core` / `portix-napi` Node-API module ships with the app; ZMODEM, Windows serial hotplug, gzip streaming, ZIP packing, directory walks, log indexing, and subnet scanning run in Rust with no local toolchain required |
| **Commands and speed** | Always-on command rail, `{{variables}}`, dangerous-command confirmation, groups, favorites, history; `Ctrl+K` Command Center with fuzzy Chinese / English search, usage ranking, and full keyboard control |
| **Field support** | 31 BusyBox-friendly checks, Markdown / self-contained HTML reports, multi-device batch execution, customer / device profiles, live resource dashboard, two-sided SHA-256 firmware verification, subnet / ARP / mDNS discovery, config backup and line-level diff |
| **Interface and language** | Title bar, activity bar, resizable sidebar and command rail; four high-contrast themes with light and dark variants; Quick Launch and Zen mode; live Simplified Chinese / English switching with a zero-hardcoded-Chinese renderer baseline |
| **Security and privacy** | Credentials in the OS keystore; OpenSSH-compatible `SHA256:base64` host fingerprints with in-place update; zero telemetry and zero crash upload, with outbound hosts audited by script |
| **Download and updates** | NSIS installer, portable exe, and zip bundle; mirrored on GitHub and Gitee; auto mode only falls back between first-party sources (Gitee / GitHub), relays are opt-in |

## Demos

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/ui/demo-serial-tftp.gif" alt="U-Boot auto-burst and built-in TFTP flashing"><br><sub>U-Boot auto-burst + built-in TFTP + live baud switch</sub></td>
    <td width="50%" align="center"><img src="docs/ui/demo-shellfs-editor.gif" alt="ShellFS fallback and remote editing on BusyBox"><br><sub>ShellFS fallback + cwd following + remote `.bak` edits</sub></td>
  </tr>
</table>

<p align="center">
  <img src="docs/ui/demo-cmd-diag.gif" alt="Command Center and 31-check diagnostics HTML report" width="900"><br>
  <sub><code>Ctrl+K</code> Command Center + 31 BusyBox checks + self-contained HTML report</sub>
</p>

## Download

[**Download the latest v2.10.2 →**](https://github.com/yanxici/ssh-workbench/releases/latest) · [**Gitee mirror for mainland China →**](https://gitee.com/w3554334905/ssh-workbench/releases)

Production releases target Windows 10/11 x64 only. Pick one of three packages:

| Option | File | Notes |
| --- | --- | --- |
| Installer (recommended) | `ssh-workbench-Setup-2.10.2.exe` | Choose the install directory and desktop shortcut; supports in-app auto-update |
| Portable | `ssh-workbench-2.10.2-portable.exe` | One exe, no registry writes, good for a USB stick or jump host |
| Zip bundle | `ssh-workbench-2.10.2-win.zip` | Unzip and run `Portix.exe`; easy to mirror onto an internal share |

Use the Gitee mirror first when GitHub is slow or blocked. If Gitee is unavailable, use GitHub directly or manually prefix a complete GitHub download URL with `https://gh-proxy.com/` (a third-party relay with no availability guarantee). The updater stays first-party in auto mode: it tries Gitee first without a proxy and falls back to GitHub; with an update proxy configured, GitHub differential updates come first. Third-party mirrors are used only when explicitly selected.

> [!WARNING]
> Release builds are not Authenticode-signed, so Windows SmartScreen may report an unknown publisher. Choose **More info → Run anyway**. The SHA-512 of each artifact is recorded in `latest.yml`; `Get-FileHash -Algorithm SHA512` prints hex, so convert it to Base64 before comparing.

## Recent updates

### v2.10.2 · 2026-12-28

- **Fixed welcome page top content being clipped:** when the welcome page had a lot of content, the top icon and version label were pushed out of view and could not be reached even by scrolling to the top; long content now scrolls naturally from top to bottom, and the scrollbar style matches the rest of the app.
- **Fixed uneven welcome page quick-launch cards:** the fifth Command Center card used to drop alone onto a second row on wide screens; all five cards now sit in one row on wide screens and switch to 3 or 2 columns on narrower windows without squeezing or leaving large gaps.
- **Fixed an occasional horizontal scrollbar on the welcome page:** with both side panels open and a narrow window, the welcome page no longer shows a stray horizontal scrollbar at the bottom, and the recent connections list stays readable in narrow windows.

### v2.10.1 · 2026-12-28

- **Fixed 45 verified P0–P3 security, reliability, and transfer defects:** hardened input/path validation, log redaction, and config storage fault tolerance, and improved recovery for streaming folder transfers, firmware workflows, and the Rust native core.
- **More reliable sessions, command wall, and UI state:** resolved edge cases across async state sync, terminal focus, disconnect cleanup, and resource release to prevent stale responses and leaked background handles.

### v2.10.0 · 2026-12-27

- **Faster connections, folder transfers, TFTP, and native serial:** added shared SSH connection pooling with hop-by-hop ProxyJump reuse, tar+gzip streaming fast-lane for folder transfers preserving mtime (with automatic SFTP/ShellFS fallback), RFC 7440 TFTP sliding windows, and a Windows native Overlapped async serial I/O engine with zero idle polling.
- **Stronger SSH auth, safety guards, and monitoring:** added passwordless `none` auth probing, Windows OpenSSH Agent to Pageant fallback, optional Agent forwarding, OpenSSH user sidecar certs & `@revoked` checks, secret-prompt paste protection (also blocking Sync Input leaks), lossy-decode remote save confirmation with backup retention, Windows DLP `.portix-recover` config recovery, 512 KB rolling redacted runtime logs, and streaming resource metrics with live network throughput and auto-suspend.
- **Pinyin search, context boost & multi-step macros:** added zero-dependency pinyin initial search, session-context auto-boosting, true multi-step macro workflows (`wait`, `@ref`, unified `{{var}}`) with a structured step editor, and transparent unsigned-release notices before installing updates.

### v2.9.6 · 2026-12-25

- **Faster cold startup & lighter Chinese launch:** English UI strings are now loaded on demand instead of blocking default Chinese launches; settings, connections, and commands are fetched in parallel during startup, and the terminal module waits until after first paint before idle prefetching (~13% faster cold startup).
- **More transparent auto-updates:** Auto update mode now only falls back between first-party sources (Gitee mirror and GitHub official) and never relays update checks through third-party proxies silently; third-party mirrors remain available when explicitly selected in Settings.
- **State-freshness fixes & cleaner codebase:** resolved stale-closure risks across command center sorting, editors, diagnostics, and history views, split the stylesheet into focused modules, and archived older changelog entries.

### v2.9.5 · 2026-12-14

- **Editor draft protection & app-close confirmation:** fixed unsaved drafts being lost when reopening an open file from the tree, opening a 6th tab, or closing the app window; closing now prompts Save All / Discard / Cancel, and opening another file no longer aborts background large-file streaming.
- **Safer remote overwrite, save & transfer integrity:** overwrite uploads and remote saves now use isolated temporary backups without ever touching user `.bak` files, abort on backup failure, verify transferred byte counts and remote close status before committing, prevent post-cancel commits, and resolve Windows case/special-char filename collisions during folder downloads.
- **Reliable retry & multi-device isolation:** manual download retries resume from existing `.part` checkpoints, folder upload retries preserve original target nesting, and backup diff / firmware online-wait panels discard stale responses after switching target devices.

### v2.9.4 · 2026-12-12

- **Liquid Glass dialog legibility & smoother squircle corners:** fixed overly sharp modal corners with true squircle curvature and raised overlay opacity (0.88 with blur, 0.96 under software rendering) so dense terminal output no longer bleeds through dialogs.

### v2.9.3 · 2026-12-12

- **Experimental Liquid Glass shell & Terminal Bento frame toggles:** opt in from Settings for translucent glass chrome, squircle cards, and an optional floating terminal frame while keeping the terminal canvas opaque and lag-free (auto-disables blur under software rendering).
- **Toggleable title-bar shell picker & sidebar alignment polish:** hide the title-bar shell dropdown from local terminal preferences, and align sidebar search inputs flush with the lists below.

### v2.9.2 · 2026-12-12

- **No more blind typing or stuck single-line prompts on embedded Linux:** SSH sessions now explicitly negotiate standard echo and newline modes on connect instead of relying on the remote device's default terminal state.
- **One-click "Reset terminal" in the context menu:** if interrupting an interactive program or transfer with Ctrl+C leaves the cursor, alternate screen, or remote echo broken, right-click the terminal and choose **Reset terminal** to recover immediately without reconnecting.

### v2.9.1 · 2026-12-11

- **Switching and reopening editor tabs behaves properly:** a file tab moved to the background is no longer unmounted, so returning to it shows exactly what you left there; reopening a tab that is already open in the background no longer discards it and re-reads the file.
- **The command palette no longer washes out the window in the dark theme:** its backdrop used to lift the whole window into grey haze in dark mode, which is fixed; buttons that carry warning colours, such as confirm and delete, are now legible in both themes.
- **Smoother progress bars:** transfers, update downloads, log playback, firmware upload and scans no longer jitter on every step, and their heights, corners and track colours are consistent; the first sliver of progress is no longer invisible right after a transfer starts.
- **Context menus and the log player close gracefully:** they used to vanish the instant you clicked or pressed Esc; now they have a closing animation symmetric with the opening one, and opening a menu elsewhere right after closing one works correctly.
- **Local terminal settings and the ZMODEM dialog are easier to use:** the start-folder field in settings and the buttons next to it no longer wrap onto two lines; in the ZMODEM confirmation dialog a long session name is truncated, the hint text is grouped, and a long status message can no longer distort the progress area.

### v2.9.0 · 2026-12-11

- **A built-in local terminal, usable without connecting to anything:** it opens instantly and detects the shells already on your machine (PowerShell, CMD, Git Bash, WSL, and more). Pick the default shell and start folder in settings, browse to the folder instead of typing it, keep the live working directory in sync, and jump to it in Explorer with one click; a new split pane inherits the current shell and folder.
- **Remote file editing and large logs became workspace tabs:** several remote files and large logs can stay open side by side without covering each other, each keeps its own unsaved edits, closing asks per file, and switching plus closing share one set of shortcuts.
- **No more "upgraded and the window will not open":** stale graphics caches are cleared across major upgrades while connections and keys are preserved, and rendering is enabled only for the visible split pane, so opening many tabs no longer leaves a blank pane.
- **A few long-standing annoyances fixed:** the sidebar file browser brings back "open terminal here", jump-host disconnects and errors are reported instead of silently swallowed, and an unavailable OS keystore now gives a clear warning.

### v2.8.1 · 2026-12-10

- **The app opens faster:** startup no longer waits for every preparation step before showing a window. The first screen is drawn right away and the remaining background checks and setup are deferred until you can already work, so windows appear and respond to the first click noticeably sooner — the older the machine, the bigger the difference.
- **A lighter first screen:** the window no longer loads panes and components you are not using yet; they are pulled in only when needed, so opening is quicker and no longer stutters right after launch.
- **Smoother releases through the mainland China mirror:** several problems in mirroring releases were fixed, so the official channel and the mirror stay in step and downloads plus auto-update no longer stall halfway.

### v2.8.0 · 2026-12-10

- **A newer runtime and rendering engine underneath:** the app runtime, UI renderer, terminal component, and styling toolchain are upgraded together, so windows open faster, tabs and panes respond immediately, and typing echo plus large output finish sooner.
- **Steadier with huge logs and heavy load:** opening remote logs of tens to hundreds of megabytes, or keeping many sessions running for hours, now holds memory and responsiveness far better instead of slowing down over time.
- **Much stronger window isolation:** the interface runs in its own sandbox, so a misbehaving page cannot touch files or commands on your machine, and external web pages cannot borrow the app's capabilities to read local data or launch programs.
- **Nothing lost when you upgrade:** saved connections, groups, commands, themes, shortcuts, and stored keys are kept as they are; the installer upgrades in place and auto-update keeps working, with no uninstall and reinstall.

### v2.7.7 · 2026-12-09

- **Saving big edits and reading files in the background are steadier:** when you edit and save a large remote file, the app now tracks the write itself, stops cleanly if something goes wrong, and clears away its temporary work instead of leaving a half-written file behind. Reading large files and logs in the background is also less likely to get stuck on a single oversized read.
- **Connecting, reconnecting, and terminal window sync are more reliable:** every stage of a connection is now tracked in one place, so opening a session, reconnecting after a drop, and switching windows no longer fight over the same state. Terminal windows stay in sync more accurately, and failures wind down in a fixed order instead of leaving a half-open session.
- **Stable over long sessions:** with many sessions open or the app left running for hours, resources and state are released more thoroughly, so it is less likely to slow down or stall over time.

### v2.7.6 · 2026-12-09

- **Large file transfers are back to full speed:** the regression from the previous release that halved throughput on tens-of-megabytes transfers is fixed, so transfers run at full bandwidth again. A rare clash between idle cleanup and a just-started transfer could also stall a transfer; that risk is gone too.
- **Firmware flashing on some routers and switches no longer fails:** some older devices announce a block size with a decimal point, a negative number, or an out-of-range value, and the negotiated result could differ between code paths, making a flash fail halfway. These values are now handled the same way everywhere, so those devices flash through cleanly.
- **More reliable checks for file-tree keyboard use and transfers:** automated checks covering file-tree keyboard operation, large transfers, and flashing parameter edge cases are stronger, with fewer false alarms and fewer missed problems.

### v2.7.5 · 2026-12-09

- **Smooth browsing for huge logs and directories:** remote log files of tens or hundreds of megabytes and remote directories with thousands of entries no longer freeze the UI. Loading upwards keeps your reading position, live tail fetches only new content without hijacking the scrollbar, and arrow keys move smoothly while keeping keyboard focus.
- **Lighter background output, error records, and file transfer:** background tabs use less CPU and power while streaming, very long error text no longer slows the UI, large terminal transfers keep the interface responsive, and paging through big Chinese (GBK / GB18030) logs is faster and steadier across page boundaries.
- **No more frozen playback for oversized legacy recordings:** opening a legacy session log above 64 MB shows a clear message and suggests switching to the new format, while regular legacy logs now load in batches so the replay window stays responsive.


### v2.7.4 · 2026-12-08

- **Selectable replacement mode when importing connections and commands**: in addition to merge modes, imports can now replace all local connections or commands in one step with clear impact warnings, confirmation prompts, old-credential cleanup, and rollback protection on write failure.
- **300 ms hover delay for command wall tooltips**: moving the pointer across the command rail toward the terminal no longer flashes popovers on every card; hovering for 300 ms shows the full command and usage hint, while leaving, clicking, dragging, right-clicking, resizing, or window blur dismisses it cleanly—without live terminal log scrolling interrupting the preview.

### v2.7.3 · 2026-12-06

- **More reliable large-file transfer and saving**: large file edits now write in chunks, so network hiccups can be located and rolled back, temporary files and backups are cleaned up, and no half-written file or leftover copy remains; local configuration writes also survive power loss or crashes more reliably.
- **Safer windows and IPC**: pages other than the app's own page can no longer call internal file or command capabilities, and the main window cannot be navigated to external sites; update sources accept only safe protocols so an unknown installer cannot be substituted.
- **Smoother terminal and batch operations**: heavy terminal output costs less UI work, directory listings refresh once after a batch transfer, and closing the flashing panel immediately stops probing so serial flashing is not disturbed.
- **Fixed proxy tunnels rejecting large first payloads**: dynamic forwarding no longer closes connections whose client sends a sizable payload right after connect.
- **Default groups fixed in the English UI**: new commands and connections no longer split the default group into two language-specific groups, and group filtering shows the right entries.

### v2.7.2 · 2026-12-04

- **Remote editor**: Edits made while a save or reload is in progress stay marked as unsaved. A late save response can no longer close a different tab or a newly reopened copy of the same file.
- **Logs and file transfers**: Chinese characters spanning page boundaries in large GBK logs display correctly. Downloading an empty folder creates it locally, and rapid local folder navigation keeps the last folder you selected.

### v2.7.1 · 2026-12-04

- **Fixed wrapped-prompt input overwriting the prompt line:** preserved and reconciled terminal resize sync across initial connect, shared-connection new tabs (`openShell`), split panes, and auto-reconnect so remote PTY columns stay aligned with xterm after wrapping.
- **Fixed double-nested folder uploads for same-name directories:** uploading a local folder whose name matches the remote target directory (such as local `tmp` → remote `/tmp`) now places files directly inside `/tmp` instead of creating `/tmp/tmp`, while distinct folder names still keep their root directory name.

### v2.7.0 · 2026-12-04

- **Faster multi-host workspace and terminal controls:** added Quick Connect on the launch page (supporting `user@host`, `host:port`, IPv6, and full `ssh` commands), tab switcher and middle-click close, connection color bars, split-pane temporary maximize and per-pane sync mute, named multi-host workspace snapshots (save, restore, rename, delete), plus status-bar address copy, click-to-reconnect, live serial baud menu, and active background task pills.
- **Smoother file navigation, remote editing, and >32 MB log viewing:** added instant local filename filtering (`/`) across all three file views without extra SFTP traffic; right-clicking selected remote paths in the terminal can open in editor, reveal in files, or download; upgraded the remote editor with up to 5 file tabs, reload, lightweight syntax coloring for <2 MB config files, inline three-way save conflict resolution, and open-with-local-app; files over 32 MB now open in a read-only 1 MB tail window with load-up, head/tail jump, and live Tail Follow.
- **Serial monitoring and immediate async feedback:** added local millisecond arrival timestamps and alert keyword counters (`Kernel panic`, `Out of memory`, `Call Trace`) to the serial guide bar; added immediate loading/busy states and race guards across large-file opening, file actions, backup restore, log export, and upload target selection, plus fixed remote gzip circuit-breaking and reconnect time dividers.

### v2.6.1 · 2026-12-03

- **Embedded editor polish and gutter overlap fix:** fixed transparent line-number gutters and non-monospace fallback on Tailwind 3 release builds, fixed selection layering, and added viewport search-match highlighting, occurrence highlight, word wrap, go-to-line, and context menu.
- **Persistent connection group collapse state:** connection sidebar group fold state now persists across restarts and follows group renames and deletions automatically.
- **Faster log replay, ZMODEM, and TFTP transfers:** added Rust-indexed paginated streaming replay for large session recordings, 256 KB buffered ZMODEM I/O (3–5× faster with hardened multi-file/ZFIN completion), and 512 KB sliding-window TFTP reads (~50% faster).

### v2.6.0 · 2026-12-03

- **A new Rust native core:** added the `portix-core` / `portix-napi` Node-API module shipped with the installer, so users need no local Rust toolchain. ZMODEM handling, Windows serial hotplug, gzip streaming, ZIP packing, directory walks, log indexing, and subnet scanning now run in Rust, making large transfers, terminal output, and bulk file operations more stable and faster.
- **Embedded high-performance remote file editor:** opening remote files now creates a workspace tab alongside terminals instead of a modal dialog, supporting files up to 32 MB with terminal highlight reuse, compressed background streaming with instant first paint, and responsive multi-megabyte search.
- **Faster startup and lower idle memory:** lazy-loaded heavy startup modules to open the window faster with less idle memory; serial hotplug now responds immediately, and bulk file counting and archive packing are noticeably faster.

### v2.5.7 · 2026-12-02

- **Fixed terminal `cd` following for real-world shell workflows:** directory tracking now works reliably with Tab completion, arrow-key history, focus events, `cd -`, aliases/scripts, and failed-`cd` recovery across standard Linux hosts and minimal BusyBox/Alpine shells.
- **No unwanted sidebar jumps plus reconnect/snippet coverage:** running non-`cd` commands like `ls` no longer pulls the file tree away when browsing another folder; also added CWD reset on reconnect, quick-command `cd` tracking, and split-pane sync follow.

### v2.5.6 · 2026-12-02

- **Highlight rule import and export:** save terminal output highlight rules as JSON to share or migrate, and import with either "Merge (skip duplicates)" or "Replace current rules" taking effect immediately.
- **Delete button hitbox fix:** prevented the invisible native color input from overflowing past its 24×24px swatch onto the adjacent swatch and delete button, restoring full clickability across the delete icon.

[Read the full changelog →](./CHANGELOG.md)

## Keyboard shortcuts

| Action | Default shortcut |
| --- | --- |
| Command Center | `Ctrl+K` |
| New connection | `Ctrl+N` |
| Settings | `Ctrl+,` |
| Toggle connection sidebar | `Ctrl+B` |
| Toggle command rail | `Ctrl+Alt+B` |
| Zen focus mode | `Ctrl+Shift+Z` |
| Terminal search | `Ctrl+F` |
| Close current tab | `Ctrl+Shift+W` |
| Move pane focus | `Ctrl+Alt+Arrow keys` |

Every configurable action can be rebound under **Settings → Shortcuts**, with conflict detection.

## Build from source

Requires Node.js 20+ and npm.

```powershell
git clone https://github.com/yanxici/ssh-workbench.git
cd ssh-workbench
npm install --omit=optional
npm run dev
```

Common gates:

| Command | What it does |
| --- | --- |
| `npm run check` | Type-check main and renderer plus ESLint |
| `npm run test:docs` | README / CHANGELOG version sync with `package.json` |
| `npm run test:ipc` | IPC constants, registrations, and error-envelope completeness |
| `npm run test:features` | Host-key, folder-upload, and TFTP regressions |
| `npm run test:unit` | Vitest unit tests (`tests/**`, shared logic and pure functions) |
| `npm run verify:sandbox` | Renderer sandbox and preload dependency boundaries |
| `npm run verify:privacy` | Telemetry dependencies, `crashReporter`, and unlisted outbound hosts |
| `npm run test:verify` | The full `verify-*.cjs` regression suite |
| `npm run verify:prepackage` | Complete pre-packaging gate |
| `npm run build:win` | Windows installer, portable exe, and zip; runs the integrity-label check first |

## Project layout

| Path | Contents |
| --- | --- |
| `src/main/` | Electron main process: SSH, serial, SFTP, TFTP, updater, local storage |
| `src/preload/` | Typed `window.api` bridge; the renderer never uses raw IPC strings |
| `src/renderer/` | React 19 UI, xterm 6 terminal, panels, and i18n dictionaries |
| `src/shared/` | IPC contract, shared types, remote-path rules |
| `native/` | Rust native core: ZMODEM, serial hotplug, gzip, ZIP, directory walks, and log indexing over Node-API |
| `scripts/` | Regressions, docs sync, privacy audit, theme and packaging checks |
| `docs/` | Design notes, UI captures, milestone records, release checklist |

## Privacy and security

- **Zero telemetry.** No analytics or crash-reporting SDK and no `crashReporter` in the source. `npm run verify:privacy` scans dependencies, source, and every http(s) host.
- **Only necessary traffic leaves the machine.** Startup reads the update manifest once from Gitee or GitHub; everything else goes to the SSH / serial host you choose. The project has no telemetry server of its own.
- **Credentials stay local.** Passwords and key passphrases go through Electron `safeStorage` and the OS keystore. Connections, history, settings, and transfer records live under `%APPDATA%\ssh-workbench\data\`.
- **Host keys can be updated.** Fingerprints use OpenSSH-compatible `SHA256:base64`. When a device changes its key, review the old → new diff and confirm in place; legacy `SHA256:<hex>` records migrate automatically.
- **Error logs are never uploaded.** Runtime errors go to the in-app error log for you to copy or export. Recordings and diagnostic reports are written only where you choose.

## Known limitations

- Production releases currently cover Windows 10/11 x64 only; macOS and Linux build scripts exist but are outside the release scope.
- Release files are not code-signed, so SmartScreen may warn about an unknown publisher.
- In-app auto-update works only with the NSIS installer; portable and zip builds must be replaced manually.
- Serial sessions expose only the terminal. Metrics, diagnostics, firmware, batch, SFTP, and tunnels are SSH-only because they run remote commands.
- Update checks rely on Gitee / GitHub release metadata; fully offline environments must distribute installers manually.

## Documentation

- [Architecture and roadmap](./DESIGN.md)
- [UI captures and milestone notes](./docs/ui/README.md)
- [Full changelog](./CHANGELOG.md)
- [Release checklist](./docs/archive/RELEASE_CHECKLIST.md)
- [Architecture walkthrough and troubleshooting](./docs/agents/architecture-and-troubleshooting.md)

## License

[MIT](./LICENSE).

<p align="center"><sub>Portix — SSH, serial, and field support in one window.</sub></p>
