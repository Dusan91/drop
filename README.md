# DROP

DROP is a private, single-dataset application served by a Mac to trusted devices. The production server binds only to `127.0.0.1` and serves the frontend, API, and WebSocket endpoint. It has no application login: **anyone who can connect can read, change, export, and delete the entire dataset**. See [the security boundary](docs/security-boundary.md) before deployment.

## Install and develop

Install Node.js matching `package.json` (`^22.18.0` or `^24.0.0`), pnpm 10.34.9, and a C compiler (Xcode Command Line Tools on macOS). The native storage build uses the headers from your Node installation; set `NODE_INCLUDE_DIR` if they are installed separately. Then from the repository root:

```sh
pnpm install --frozen-lockfile
cp .env.example .env
pnpm dev
```

Open `http://127.0.0.1:5501` on the development Mac. Development binds to loopback; do not expose the development server through Serve. `pnpm typecheck` checks types and `pnpm test` builds and runs the tests.

## Production on macOS

Set `DROP_EXTERNAL_ORIGIN` in `.env` to the exact HTTPS origin you will use, for example `https://mac.example.ts.net`, without a trailing slash. Build and start:

```sh
pnpm install --frozen-lockfile
pnpm build
./scripts/start-macos.sh
./scripts/stop-macos.sh
```

Start again after stopping or after changing configuration. Start and stop are safe to repeat; they manage only the recorded process started by these scripts. The start script waits for the server's listening message and reports startup errors or timeout. The scripts do not configure Tailscale, launch at login, or restart after a crash. Run them as the same macOS user. State and logs are in `.data/run/`; logs are replaced on each start. A control lock prevents simultaneous operations. If interrupted while operating, inspect `.data/run/control.lock` and remove that empty directory only after confirming no script is running. If a PID file refers to an unrelated process, inspect it before manually removing the stale file; the scripts deliberately refuse to signal that process.

## Configuration

Values in the shell environment take precedence over `.env`. The server loads the root `.env`; see `.env.example`.

| Variable | Meaning |
| --- | --- |
| `DROP_EXTERNAL_ORIGIN` | Required in production; exact browser-facing HTTPS origin. Use the same origin on every device. |
| `API_PORT` | Loopback server port, default `3200`. Match the Serve target to it. |
| `VITE_PORT` | Development frontend port, default `5501`; also used for development origin checks. |
| `DROP_DATABASE_PATH` | Optional absolute persistent SQLite path; default `<repository>/.data/store/drop.sqlite`. |
| `HOST` | If set, must be `127.0.0.1`; other values are rejected. |

## Data, migrations, and backups

The database is `.data/store/drop.sqlite` by default. Its SQLite WAL and shared-memory files may be alongside it. Attachments are in the sibling directory `drop.sqlite.attachments`; with a custom database path, the directory is `<database filename>.attachments` alongside that file. Keep both outside the frontend build and cloud-synced folders; protect them as private data. The attachment directory must be owned by the server user and inaccessible to other users.

Migrations run automatically when the server opens the database; there is no separate migration command. Back up before upgrading: stop the server and make a consistent private copy of the entire database directory, including any SQLite sidecars and the matching attachment directory. Leave the `<database filename>.lock` file in place while operating the server; the OS releases the lock when the process exits.

When restoring a backup, stop DROP, restore the database, its matching SQLite sidecars (if any), and its attachment directory together, and run `pnpm --filter @drop/server restore:rotate` from the repository root before restarting. Use the same `DROP_DATABASE_PATH` as the server. The command assigns a new store identity and clears old sync history, receipts, and unclaimed upload stages; it keeps the restored Drops and their live attachments. Connected browsers reload the restored snapshot and hold old pending edits for review. Test this procedure before relying on it. Browser-local offline data is separate from the backup.

## Private access with Tailscale Serve

1. Install and sign in to Tailscale on the server Mac, the phone, and the MacBook. Enable MagicDNS and HTTPS certificates for the tailnet as prompted by Tailscale. Certificate issuance can disclose the machine name in public certificate transparency logs; see [platform compatibility](docs/platform-compatibility.md). Find the server Mac's tailnet DNS name with `tailscale status`. Configure `.env` with `DROP_EXTERNAL_ORIGIN=https://<server-mac-tailnet-name>` and start the production server.
2. In the Tailscale admin console, restrict the **effective** grants and legacy ACLs to the intended devices reaching the server Mac on TCP 443. Review overlapping rules, group and tag membership, shared nodes, and unmanaged devices. An owner-wide rule is insufficient if that owner has untrusted devices. Add and run both allow and deny policy tests. Do not expose the service until this boundary is verified. See [Tailscale access controls](https://tailscale.com/docs/features/access-control) and [security boundary](docs/security-boundary.md).
3. On the server Mac, after checking existing configuration, run the following for the default `API_PORT`:

   ```sh
   tailscale serve status
   tailscale funnel status
   tailscale serve --bg 3200
   tailscale serve status
   tailscale funnel status
   ```

   Use your configured API port instead of `3200`. The Serve status should show a **private tailnet** HTTPS endpoint proxying to `http://127.0.0.1:3200`. Do not use Funnel: it is public. Check all configured ports and handlers, not just 443, and remove any public forwarding to DROP using the appropriate Tailscale and router controls. Avoid resetting unrelated Serve/Funnel configuration. CLI behavior varies by Tailscale version; consult `tailscale serve --help` and the [Serve documentation](https://tailscale.com/kb/1312/serve).
4. Verify rather than assume privacy: inspect Serve and Funnel status, local IPv4/IPv6 listeners, router port forwards, and other proxies/tunnels. From an excluded tailnet device verify TCP 443 is denied; from an off-tailnet device verify the HTTPS URL cannot be reached. From LAN and tailnet peers verify the backend port cannot be reached directly. Test both allowed and denied access after policy changes. Do not claim private deployment until these checks pass.
5. On both the phone and MacBook, connect to the tailnet and open the **identical** `https://<server-mac-tailnet-name>` URL shown by Serve. Verify a read and a same-origin change, and use browser developer tools to check that `wss://<same-name>/api/v1/events` connects and receives a `ready` event. HTTPS and WSS must work through the same origin; if the proxy changes the Host authority or the browser Origin, fix the proxy rather than weakening checks. No data is protected from other local processes on the server Mac.

## Troubleshooting

- **Start fails:** read `.data/run/server.log`; check Node version, `pnpm build`, `DROP_EXTERNAL_ORIGIN`, port conflicts, database permissions, and disk space. A timeout leaves the process tracked; stop it before retrying.
- **403 or WebSocket failure:** verify the exact configured origin, DNS name, HTTPS, and Host/Origin preservation; do not substitute a LAN IP, `localhost`, or another hostname. Check the WSS request in browser tools.
- **Phone cannot connect:** check Tailscale connectivity, DNS, HTTPS certificate consent, Serve status, and effective access policy. The Mac must be awake and the application running.
- **Storage errors:** check free disk space and ownership/permissions of the database and attachment directory. Back up before attempting repairs.

See [architecture](docs/architecture.md), [platform compatibility](docs/platform-compatibility.md), and [security boundary](docs/security-boundary.md) for more detail.
