# Task 20 — final release acceptance

## Verdict

**Local automated acceptance passed; full deployment/device acceptance remains incomplete.**
Executed on macOS with Node **22.23.1**, pnpm **10.34.9**, and Chrome **157.0.8103.39** on 2026-12-08. No application source was changed. Added only the isolated clean-state acceptance script and this report.

| Check | Actual result |
| --- | --- |
| Typecheck | PASS across contracts, server, and web |
| Production build | PASS, executed by `pnpm test` through `pnpm build` |
| Automated tests | PASS: 39 total (3 contracts, 31 server, 5 web); zero failures/skips |
| Desktop and simulated-mobile E2E | PASS: 20/20 scenarios in each of two independent runs |
| Production-mode clean initialization and reopen | PASS: empty snapshot, cursor 0, stable identity, no folders/Favorites/attachments/staged uploads; all logical storage counts and attachment bytes zero |
| Physical phone / deployed HTTPS | NOT VERIFIED; prerequisites for controlled testing were not established |

Build warnings concerned dependency pure-comment annotations being removed. Tests emitted experimental SQLite/MockTimers warnings. Neither caused failures. Current tool documentation lookup was attempted through Context7 but failed due to monthly quota; no retry was made.

## Exact acceptance commands

Run from the repository root:

```sh
pnpm typecheck
pnpm test
```

Both exited **0**. The latter ran `pnpm build && pnpm -r test`, including the native server build and production frontend bundle.

The following command was executed **twice**, each time exiting **0**, with a new isolated SQLite database, attachment directory, and two fresh browser contexts:

```sh
QA_PORT=3797 \
PLAYWRIGHT_MODULE=/private/var/folders/jm/l_4dh00141d_j_nrfmjydtsr0000gn/T/opencode/drop-task15-tools/node_modules/playwright/index.mjs \
CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
TMPDIR=/private/var/folders/jm/l_4dh00141d_j_nrfmjydtsr0000gn/T/opencode \
node scripts/browser-qa.mjs
```

Clean-state check, exit **0**:

```sh
TMPDIR=/private/var/folders/jm/l_4dh00141d_j_nrfmjydtsr0000gn/T/opencode \
node scripts/release-clean-state.mjs
```

The clean-state script uses the compiled app with production request guards and a temporary persistent database. It reads the snapshot, folders, Favorites, and storage statistics through the API, closes the app, reopens the same database, and repeats assertions. It does not inspect or clear any existing user dataset.

## Browser coverage and fixed findings

Desktop viewport: **1440 × 900**. Simulated phone: **390 × 844**, DPR 3, mobile/touch enabled; additional **320 × 568** checks. These are two independent contexts of desktop Chrome, **not a physical phone, Android Chrome, or Safari**. Built frontend/server ran on loopback HTTP with development origin validation, not a production HTTPS proxy.

All 20 scenarios passed twice:

- Empty initial timeline, desktop sidebar and fixed mobile bottom navigation.
- Browser-local theme/device-name persistence.
- Bidirectional text, links, fenced code, rendered Markdown and author names; keyboard send, emulated touch send and clipboard copy.
- Bidirectional file upload and byte-exact downloads.
- Mobile edit/save, desktop delete and convergence.
- Quick Drop with exactly one copy per client after reload.
- Favorite edit/copy, colored folder creation/move, combined folder/title/content filters and sort selection.
- Folder rename/delete without data loss; Favorite removal preserves original Drop.
- Offline queued text/file survives reload; concurrent desktop writes converge on reconnect without duplicates; queued file bytes preserved.
- Exact storage counts and attachment bytes; statistics refresh.
- Every route fits desktop, 390 px and 320 px viewports with long text/code.
- Desktop keyboard skip link and focus target.
- Scrolled bottom-navigation hit testing and actual emulated tap.
- Competing edit at the same revision cannot replace authoritative content; unsaved draft preserved and save disabled.
- Retrying a disk-full draft releases an unrelated queued edit.
- Missing-folder recovery preserves authoritative content.
- Raw HTML remains inert; unsupported links/images do not load external subresources.
- Manifest/icons, active controlling service worker, legacy cache cleanup, offline shell, cached CSP, API exclusion from cache.
- No uncaught browser runtime errors.

**QA-15-1 and QA-15-2 did not reproduce in either run.** Mobile navigation, send, copy, editor save and scrolling tests used normal emulated taps, not forced clicks or keyboard workarounds. Concurrent-editor, retry, missing-folder, Markdown safety and cached-CSP regression checks also passed. Fault responses for disk-full and missing-folder recovery are simulated; this does not certify physical disk exhaustion.

## Evidence

Local temporary evidence, not a published bundle:

```text
/private/var/folders/jm/l_4dh00141d_j_nrfmjydtsr0000gn/T/opencode/
  drop-browser-qa-rpObsE/
    report.json          # 2026-12-08T10:03:57.819Z; 20/20
    desktop-final.png
    mobile-final.png
  drop-browser-qa-BuQ07J/
    report.json          # 2026-12-08T10:04:41.208Z; 20/20
    desktop-final.png
    mobile-final.png
  drop-clean-state-KaCncH/
    report.json          # 2026-12-08T10:04:35.493Z; fresh/reopened empty
```

Each browser run shut down its own server/browser. Existing `.data` storage and private network configuration were not modified.

## Device/deployment availability

Read-only discovery commands and results:

| Command | Result |
| --- | --- |
| `node --version` | `v22.23.1` |
| `pnpm --version` | `10.34.9` |
| `printenv PLAYWRIGHT_MODULE CHROME_PATH DROP_EXTERNAL_ORIGIN API_PORT` | No values supplied |
| `command -v tailscale` | `/usr/local/bin/tailscale` |
| `tailscale status` | Server Mac and Android phone online; second Mac offline |
| `tailscale serve status` | Existing tailnet-only handlers on 443, 3100 and 5500, targeting loopback 49374, 3100 and 5500 respectively; none identified as this DROP instance |
| `tailscale funnel status` | Same listed handlers reported as tailnet-only; not an independent external-access test |
| `lsof -nP -iTCP:3200 -sTCP:LISTEN` | No listener; exit 1 |
| `command -v adb` | `/opt/homebrew/bin/adb` |
| `adb devices -l` | Only `emulator-5554`; no controlled physical phone |

An online tailnet phone is not evidence that its browser was tested. No DROP external origin was supplied, no root `.env` was present, and no listener was found on the documented default backend port. Existing proxy handlers were left untouched; no private deployment was created or certified.

## Acceptance criteria still unverified

- Physical iPhone Safari and Android Chrome: real soft keyboard/IME, selection, toolbar/safe-area resizing, scrolling and taps, including the previously fixed mobile findings.
- Native file/photo/camera picker and permissions, clipboard denial/manual-copy fallback, representative attachment sizes/types and native save/open/share flows.
- Actual Home Screen installation, icon appearance, standalone launch/update/uninstall, offline relaunch and storage persistence.
- Background suspension/termination, screen lock/resume, network switching, mobile quota/eviction and pending-file durability.
- Physical MacBook Safari, Add to Dock, Safari clipboard/download behavior.
- Identical configured private HTTPS origin on phone/MacBook; valid certificates, HTTPS/WSS delivery/reconnect through the real proxy, host sleep/wake.
- Effective tailnet grants/ACL allow-and-deny tests, off-tailnet denial, direct backend isolation, and router/other-proxy exposure checks.

Passing local tests does **not** close these device, browser-engine, lifecycle, or deployment-security gates.
