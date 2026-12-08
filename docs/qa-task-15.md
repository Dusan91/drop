# Task 15 — two-client browser QA

## Task 18 retest

On **2026-12-08T10:00:51.136Z**, Chrome **157.0.8103.39** passed **20 of 20** browser scenarios after the fixes. All routes fit at 390 px and 320 px; actual taps worked on the scrolled bottom navigation and on the mobile editor’s Save changes button. The expanded suite also passed the concurrent-editor, disk-full retry, missing-folder recovery, inert Markdown, and cached CSP checks. The original run below records the findings before the fixes. The physical-device and production checks remain open.

## Result

**Not release-ready:** 13 of 16 browser scenarios passed; three assertions failed across two mobile issues. Application source was not changed.

Run: **2026-12-08T09:48:24.658Z**, Chrome **157.0.8103.39**, macOS.

- Desktop: 1440 × 900.
- Phone emulation: 390 × 844, touch enabled, DPR 3; additional 320 × 568 layout check.
- Two independent, initially empty browser contexts and a new temporary persistent SQLite database/attachment directory.
- Built frontend and compiled backend, served together on loopback HTTP using development origin validation. This is **not** a production HTTPS/Tailscale deployment test and does not establish Safari compatibility.
- Build passed. Existing contract/server/web tests: **34 passed**, zero failures.

## Coverage

| Scenario | Result |
| --- | --- |
| Initially empty data, desktop sidebar, mobile navigation dimensions | FAIL: mobile navigation extends past viewport |
| Browser-local theme and device names persist after reload | PASS |
| Desktop → phone Markdown heading/bold/italic/link/fenced code, author name, clipboard copy, keyboard send | PASS |
| Phone → desktop text, URL, fenced code, touch send | PASS |
| File upload in both directions and byte-exact downloads on the other client | PASS |
| Phone edits desktop Drop; desktop deletes it; both converge | PASS using keyboard submission on phone |
| Quick Drop appears once in both timelines after reload | PASS |
| Favorite create/edit/copy, colored folder create/move, combined folder/title/content filters and sort selection | PASS |
| Folder rename/delete preserves and unfiles Drop; removing Favorite preserves original | PASS |
| Offline queued text and file survive reload; desktop writes concurrently; reconnect/reload converge without duplicates; queued file downloads intact | PASS |
| Storage Drop/folder/Favorite/attachment counts, exact attachment byte total, zero staged uploads, refresh | PASS |
| Every route at desktop/phone widths; long text/code; narrow phone | FAIL on phone composer routes |
| Desktop keyboard skip link moves focus to main content | PASS |
| Scrolled mobile bottom-navigation touch interaction | FAIL |
| Manifest standalone mode/icons, active controlling service worker, populated shell cache, no API URLs in cache, offline shell and storage status | PASS |
| Uncaught browser runtime errors | PASS: none |

Functional navigation on the phone uses keyboard activation to avoid cascading failures from the separately tested touch issue. Phone message sending and copying use actual emulated taps. No forced clicks or application-state injection are used. The suite is sequential; failed scenarios reset navigation/connectivity, not the shared dataset, so investigate the earliest failure before interpreting dependent failures on future runs.

## Findings

### QA-15-1 — mobile composer overflows and expands the layout viewport

**Severity: medium. Reproduced on a fresh dataset.**

At configured width 390 px, document scroll width and `innerWidth` become **408 px** on Drops and Quick Drop. At configured width 320 px, Drops still measures **408 px**. The initial mobile navigation rectangle is `{x: 8, y: 804.234375, width: 392, height: 70.765625}`, extending past the 390 px viewport.

Screenshots show composer textarea/file controls extending beyond their panel. Desktop routes, mobile Favorites and mobile Settings passed the horizontal-width assertions in this run. Review control sizing/minimum widths in `apps/web/src/styles.css`; root cause was not changed or conclusively established.

### QA-15-2 — mobile touch targets become unreliable after scrolling

**Severity: high for mobile usability. Reproduced in multiple runs, but not every run.**

After populating Drops, scroll halfway through the timeline and tap the bottom-navigation Quick Drop link. The link resolves as visible/enabled, but the tap times out with timeline paragraphs/articles reported as intercepting pointer events. Earlier runs also reproduced interception while tapping Save changes in the mobile editor.

Keyboard activation/submission worked. A DOM `elementFromPoint` precheck could identify the expected link while the subsequent automated tap still failed. This may be related to the expanded mobile viewport; a stacking or coordinate issue is not proven. Confirm on a physical phone before deciding the exact cause.

## Evidence

Raw JSON, failure screenshots and final screenshots from the final run:

```text
/var/folders/jm/l_4dh00141d_j_nrfmjydtsr0000gn/T/drop-browser-qa-cFiloG/
  report.json
  failure-1-0.png
  failure-1-1.png
  failure-12-0.png
  failure-12-1.png
  failure-14-0.png
  failure-14-1.png
  desktop-final.png
  mobile-final.png
```

These are local temporary artifacts, not a published evidence bundle. Each run creates its own database, fixtures and artifacts; it leaves existing `.data` untouched and shuts down its own server/browser.

## Repeat

The optional harness is `scripts/browser-qa.mjs`. It does not add a project dependency or join the default unit-test command.

```sh
pnpm build
```

Install Playwright in a separate temporary directory (or use an existing installation), then supply its module entry point and a locally installed Chrome executable:

```sh
QA_PORT=3697 \
PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs \
CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
node scripts/browser-qa.mjs
```

Alternatively omit `PLAYWRIGHT_MODULE` when `playwright` is resolvable from the project, and omit `CHROME_PATH` to use its installed browser. Choose an unused loopback port. The command exits nonzero for failed scenarios and prints its report path. Documentation lookup was attempted but unavailable because Context7's monthly quota was exhausted.

## Physical-device / deployment checks still required

- iPhone Safari and Android Chrome: actual keyboard opening, keyboard dismissal, caret/selection, IME, safe-area/browser toolbar resizing, pinch zoom, scrolling, tap targets and the two findings above.
- Native file/photo picker permissions, camera/photo attachment, clipboard permission denial/manual fallback, and downloaded-file opening/saving through Files or the native share sheet.
- Add to Home Screen, icon appearance, standalone launch, OS-level install/uninstall, standalone storage lifetime and update behavior.
- Background suspension/termination, screen lock, app resumption, network switching, and queued file durability under mobile storage eviction.
- Real phone/MacBook over the identical configured HTTPS origin: certificates, Tailscale allowed/denied access, WSS connection/reconnect, server Mac sleep/wake.
- Safari on a MacBook: Add to Dock and native download/clipboard behavior.

No physical phone was available. Manifest/service-worker checks and offline reload do **not** certify native installation or production connectivity.
