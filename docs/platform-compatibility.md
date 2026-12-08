# DROP v1 — platform and deployment compatibility

Research snapshot: 2026-12-08. The repository currently contains only `docs/architecture.md`; there is no package manifest, lockfile, application code, or Git root to inspect. Consequently, the Node/pnpm entries below are compatibility guidance, not versions already pinned by this project.

## Runtime and package manager

- Use a maintained Node.js LTS line for development and the Mac server. As of this snapshot Node 24 and 22 are LTS; prefer Node 24 for a new setup, but pin the actual choice in project configuration once the app/toolchain exists. Check the [Node.js release status](https://github.com/nodejs/node/blob/main/CHANGELOG.md) at implementation time.
- The current pnpm compatibility table lists Node 18/20/22/24/26 with pnpm 10 and 12, while pnpm 11 requires Node 22 or later. pnpm 12's standalone distribution does not need Node installed, but its npm-installed form does. Select a pnpm release compatible with the pinned Node version and record it (for example, via `packageManager` and a lockfile); do not infer a project version from this document.
- Source: [pnpm installation — compatibility](https://pnpm.io/installation#compatibility).

## Apple browser behavior and required fallbacks

| Capability | Compatibility constraint | Required product fallback / verification |
|---|---|---|
| Installable web app | On iPhone/iPad, installation is a user action in Safari's Share menu: **Add to Home Screen**. A manifest/metadata can identify the site as a web app, but cannot silently install it. On macOS Safari, users can add a site to the Dock (Safari 17+). Browser/OS versions and managed-device policy can change the available UI. | Keep the ordinary browser experience fully usable; provide brief platform-specific install directions rather than relying on a `beforeinstallprompt` prompt. Test Home Screen launch and standalone display on a physical iPhone/iPad. |
| IndexedDB/offline storage | IndexedDB is available in Safari on iOS and macOS, but browser-managed storage is quota-limited and may be evicted; private browsing and low-storage conditions are especially unsuitable as a durability guarantee. A service worker/offline shell does not make saved data permanent. | Treat local drafts and pending file bytes as valuable but fallible; catch quota/transaction failures, preserve the editor on failure, and explain recovery/reinitialization if the browser evicts data. Never claim browser storage is a backup. Test quota failure and restart/relaunch behavior on target OS versions. |
| Clipboard | Clipboard read/write is subject to secure-context and browser permission/user-gesture restrictions. It is not a reliable background capability or guaranteed from an installed web app. | Invoke from a direct user action, handle rejected promises, and provide a selectable-text/manual-copy fallback. Test from the actual HTTPS origin on iOS and macOS Safari. |
| File downloads | Downloads and opening files are browser-mediated and can differ between Safari tabs and Home Screen web apps. A download may open a preview/share flow or be saved to Files rather than appearing as a conventional desktop download. User activation and memory limits matter for generated/blob downloads. | Keep server attachment responses as safe attachment downloads, and give clear “Open/Save/Share” guidance. Use streaming/server URLs for large downloads where feasible; do not assume a fixed filesystem destination. Test representative attachment sizes and types on physical iOS hardware and macOS Safari. |

Web-platform references: [WebKit: Web Push for Web Apps on iOS/iPadOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) (Home Screen web-app context), [Apple: Add a website to the Dock](https://support.apple.com/guide/safari/add-a-website-to-the-dock-ibrw9f2d5b2a/mac), [MDN: IndexedDB API](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API), [MDN: Clipboard API](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard_API), [MDN: secure contexts](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts), and [MDN: `<a>` download behavior](https://developer.mozilla.org/en-US/docs/Web/HTML/Element/a#download). Exact behavior should be rechecked against the minimum supported OS/browser versions once those are chosen.

## Tailscale Serve and secure remote access

- Serve can reverse-proxy a local HTTP service under the machine's tailnet DNS name, terminate HTTPS at the Tailscale daemon, and forward requests to a local backend. Official CLI documentation says proxy targets can be ports/URLs and that `http://127.0.0.1` is the supported HTTP proxy form.
- The tailnet needs MagicDNS and HTTPS certificates enabled; enabling HTTPS requires admin consent and makes machine/tailnet names publicly visible in certificate-transparency logs. Tailnet ACL/grant policy still controls who can reach the service. A configured tailnet and an authorized device are required for an end-to-end access check.
- Serve forwards ordinary HTTP requests and WebSocket upgrades through its proxy path; the application must still expose its WebSocket endpoint on the same origin and correctly handle the upgrade. Verify actual `wss://` connectivity and reconnect behavior against the configured Serve instance; documentation lookup alone cannot establish this deployment-specific path.
- DROP relies on Tailscale peer authentication and reviewed tailnet access rules for remote authorization. HTTPS alone is insufficient. There is no separate application login; follow the [private deployment security boundary](security-boundary.md) before enabling remote access.
- Sources: [Tailscale Serve CLI reference](https://tailscale.com/docs/reference/tailscale-cli/serve), [Serve documentation](https://tailscale.com/docs/features/tailscale-serve), and [HTTPS certificates setup](https://tailscale.com/docs/how-to/set-up-https-certificates).

## Checks requiring devices or external configuration

- Physical iPhone/iPad: Home Screen install/launch, offline relaunch, storage pressure/eviction, clipboard permission fallback, file opening/saving/sharing, and lifecycle/reconnect after suspension. Simulator-only results do not validate real storage pressure or all OS sharing flows.
- Physical Mac with supported Safari: Dock web app and Safari-tab differences, IndexedDB quota behavior, clipboard and file-download UX.
- Configured tailnet: MagicDNS, HTTPS certificate enablement/consent, access-control policy, remote reachability, same-origin API calls, WebSocket upgrade to `wss://`, and recovery when the host or tailnet is unavailable.
- Local-only checks (once code exists): schema/manifest/static asset checks, persistence/outbox unit tests, server upload/download limits, and same-origin/CORS rejection tests.

No device, running app, or configured tailnet is present in this inspection, so those runtime checks remain unverified.
