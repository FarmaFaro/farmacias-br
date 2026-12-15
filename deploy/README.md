# FarmaFaro hosted MCP

The production resource is `https://mcp.farmafaro.com/mcp`. The hosted process binds to loopback and accepts the public hostname in the Host header. The Claude directory connects to `https://mcp.farmafaro.com/mcp/directory`. Both paths use the same WorkOS protected resource and require a signed-in human. Keep the apex and www records available for the web app.

## Identity

Use a dedicated WorkOS AuthKit production environment. Enable consumer Google and GitHub sign-in, allow eligible users to sign up, enable Client ID Metadata Documents and Dynamic Client Registration, and register the exact MCP URL as the default resource indicator. Verify that authorization-server discovery advertises S256. The server fetches WorkOS's public signing keys. Social provider secrets belong in WorkOS.

Set `FARMAFARO_AUTHKIT_ISSUER` to the HTTPS AuthKit origin in the root-owned `/etc/farmafaro/hosted.env`. The direct endpoint serves six retailers. The directory has an explicit five-retailer allowlist and never receives a Panvel queue handle. Each account has its own saved runs, keyed by the verified issuer and subject. On an installation with existing snapshot history, set `FARMAFARO_LEGACY_SNAPSHOT_SUB` to the WorkOS user ID that owns that existing database. The former `FARMAFARO_OWNER_SUB` setting is accepted during upgrades for this storage mapping. New installations can omit both. Per-user limits are 60 pharmacy requests and 600 connection or discovery requests per minute.

[WorkOS MCP integration](https://workos.com/docs/authkit/mcp) · [Access-token claims](https://workos.com/docs/authkit/connect/token-claims)

## Retailer data

| Source | Evidence available to signed-in users |
| --- | --- |
| Drogasil | Catalog, reference prices, participating branch inventory and purchase planning |
| Pague Menos | Catalog, prices, location-aware pickup quotes and purchase planning |
| Drogaria São Paulo | Catalog, prices, location-aware pickup quotes and purchase planning |
| Droga Raia | Catalog, participating-branch quantities and purchase planning |
| Farmácias São João | Catalog, pickup quotes for a specified quantity and purchase planning |
| Panvel (direct endpoint) | Serialized pickup quotes using the FarmaFaro account |

Check upstream availability, attribution, caching terms and rate limits when changing sources or adding feeds. A pickup offer verifies the requested packs for collection. Report a branch count only when the source supplies one. Published evidence and outstanding partner requests are tracked in [the retailer access issue](https://github.com/FarmaFaro/drogasil-cli/issues/32).

## Installation and routing

1. Inventory the current release, service identities, environment file paths, scheduled jobs and persistent storage on the source machine. Back up SQLite using its online backup API. Validate the restored copy with `PRAGMA integrity_check` and compare table counts before switching clients. Handle environment files and snapshots as private data.
2. On the destination create a dedicated service account named `farmafaro` with home `/var/lib/farmafaro`. Put the tested checkout under `/opt/farmafaro/releases`, install the locked dependencies using `npm ci`, and run `npm test`. Point `/opt/farmafaro/current` and `/opt/farmafaro/node` at the tested release and Node runtime. Keep the release root-owned and the state directory writable by the service account. Configure source-specific inventory databases and monitoring from the source inventory.
3. Install the MCP, Panvel worker and tunnel units in this directory. The application uses port 8791. Store the dedicated tunnel credential at `/etc/farmafaro/tunnel-token` with root-only access, and install the cloudflared binary at `/opt/farmafaro/cloudflared`. Use a separate tunnel and a proxied CNAME for the MCP hostname.
4. During staging the new tunnel may return a maintenance 503. For activation route only the hostname and path expression `^(/mcp(/directory)?|/\.well-known/oauth-protected-resource(/mcp(/directory)?)?)$` to `http://127.0.0.1:8791`, preserving the public Host header. Finish with an HTTP 404 catch-all. Public traffic must never reach the private HTTP listener. Run systemctl daemon-reload and enable the hosted service and tunnel after configuring their files.
5. Check the challenge, look up its resource metadata, and complete the OAuth flow from Claude Desktop and ChatGPT for macOS. Check both personal and outside accounts. For each client verify tool discovery and invocation, restart the hosted unit, then verify again. Check both retailer lists, catalog search and stock from the destination. The two partner checkout services can establish pickup without establishing a physical shelf count.
6. For the nightly presentation check, install the companion service and timer. Supply the monitoring environment in the root-owned `/etc/farmafaro/monitor.env`. Run the service once and check its exit status. Enable the destination timer when retiring the source schedule so only one host sends the nightly report.
7. Switch the installed connectors only after the new connection works. Keep the original service available for rollback during the cutover. Once clients and data are verified, stop the old dedicated service and tunnel reversibly, retest, and remove only the retired service's credentials, DNS record and tunnel. If a check fails, restore the old connection and the new tunnel's maintenance response. Keep a verified backup until recovery has been exercised.

## Shared Panvel worker

Run the hosted process and worker on Node 24 or newer with the same local SQLite queue. The worker runs as `farmafaro` under Xvfb with the existing Chrome profile. Enable `farmafaro-panvel.service`. Its file lock grants a single worker ownership of that profile. The signed-in endpoint returns a job ID from `pharmacy_stock`. Poll `pharmacy_pickup_status` as the same user and use `nextOffset` to read more branches. Results expire after one hour. Prices are scoped to the service account.

On a failed basket check or a login prompt, the worker records a durable pause and reports the reason through journald and the configured Sentry destination. Stop the worker before performing a normal Panvel login or maintenance. Restore access to the same account and run the one-shot recovery as the service user:

```sh
systemctl stop farmafaro-panvel
runuser -u farmafaro -- env HOME=/var/lib/farmafaro PATH=/opt/farmafaro/node/bin:/usr/bin:/bin xvfb-run -a /opt/farmafaro/node/bin/node /opt/farmafaro/current/bin/panvel-worker.js --resume
systemctl start farmafaro-panvel
```

Recovery reopens the browser, replays any pending basket journal and checks the saved account and basket before the queue resumes. The interrupted lookup receives a terminal status. A basket mismatch requires operator reconciliation with the saved state. Preserve the queue, profile and transaction journal during investigation.

Run `scripts/check-hosted-chains.mjs` as the service user under Xvfb in the release directory with the worker stopped. It uses two test subjects trusted only on loopback, a temporary queue, the service account’s actual retailer session, and a separate signed-out profile for the expired-session check. Use `--chains-only` to test the catalog and retail routing without using a basket.

Build the Claude directory distribution with `python3 scripts/package-remote-plugin.py --format claude-directory --output farmafaro-directory.zip`. The package pins the directory URL and ships five-chain instructions.

## Driving distance, staging and deploys

`plan_purchase`, `pharmacy_stores`, `pharmacy_stock` and `find_nearby_stock` can report driving distance and time from Google's Routes API for Drogasil, Pague Menos and Drogaria São Paulo. Every branch is measured from one origin: the coordinates the shopper sent, or the CEP geocoded once by Google and cached for up to 30 days. Only the five closest branches per chain by straight line, plus the stops a plan names, are sent to Google. The planners choose and order branches by the same distance the answer shows (Drogasil through `rankStores`), and each stop is described by its own distance from the origin; no round trip is computed. Each branch carries `distance` (`basis`, `provider`, `straightLineKm`, `drivingKm`, `drivingMin`) and each response carries `distanceInfo` with the attempts, a Portuguese guidance line and, when the shopper explicitly asked for driving and no provider answered, the notice “A distância de carro está temporariamente indisponível. As distâncias abaixo são em linha reta.” Without `DISTANCE_PROVIDERS`, results are unchanged.

| Setting | Default | Meaning |
| --- | --- | --- |
| `DISTANCE_PROVIDERS` | empty (off) | Ordered driving providers: `google`, or `simulated` outside production. Straight line is always the last resort. |
| `GOOGLE_MAPS_API_KEY` | none | Key restricted to Routes API and Geocoding API. Lives in `/etc/farmafaro/hosted.env` or `hosted-staging.env`. |
| `DISTANCE_GOOGLE_MATRIX_PER_DAY` / `_PER_MONTH` | 280 / 9000 | Route elements FarmaFaro may use. Days and months follow Pacific time, as Google bills. |
| `DISTANCE_GOOGLE_GEOCODE_PER_DAY` / `_PER_MONTH` | 90 / 2500 | Geocoding requests FarmaFaro may use. |
| `DISTANCE_SHORTLIST` | 5 | Closest branches per chain sent to the driving provider. |
| `DISTANCE_DB` | `~/.local/share/farmafaro/distance.sqlite3` | Usage counters and cached CEP points. Without it no paid call is made. |

Units are reserved in a SQLite transaction before each call, so concurrent requests cannot pass a limit. A rejected key or a spent limit sends one Sentry event per hour (`operation:distance_provider`). A provider that fails three times in a row is skipped for five minutes. Set Google Cloud quotas and a budget alert as well; the defaults above keep staging and production together below Google's free monthly amounts.

Staging (`farmafaro-mcp-staging.service`) listens on `127.0.0.1:8792` with its own key in `/etc/farmafaro/hosted-staging.env`, its own state in `/var/lib/farmafaro-staging` and no Panvel queue. `farmafaro-staging-sync.timer` deploys each new commit on `main` to staging after `npm ci` and `npm test` pass. Non-secret settings live in `/etc/farmafaro-distance/{production,staging}.env`, which `farmafaro-deploy` may edit. `FARMAFARO_STAGING_MODE` in `staging.env` switches staging between `--http` and `--hosted` without root.

Staging is public at `https://mcp-staging.farmafaro.com/mcp` only in `--hosted` mode. It signs in through the separate WorkOS Staging environment of the FarmaFaro project, whose default resource indicator is that address and whose sign-up is off, so only its existing users can sign in. Its tokens are never valid for production, and production's are never valid for staging. The Cloudflare tunnel routes the staging hostname to port 8792; never route it while staging runs with `--http`. Staging's `staging.env`:

`FARMAFARO_ENVIRONMENT` names the deployment: `production` (the default when unset) or `staging`; any other value stops the server at startup. Everything that differs between the two derives from it in `src/environment.js`: the address sign-in tokens must name (`https://mcp.farmafaro.com/mcp` or `https://mcp-staging.farmafaro.com/mcp`), the Sentry `environment` of every event, and whether the simulated distance provider is allowed. Staging's `staging.env`:

| Setting | Staging value | Meaning |
| --- | --- | --- |
| `FARMAFARO_ENVIRONMENT` | `staging` | The deployment, as above. |
| `FARMAFARO_STAGING_MODE` | `--hosted` | WorkOS sign-in. |
| `FARMAFARO_AUTHKIT_ISSUER` | the Staging AuthKit origin | Issuer of the staging tokens. |
| `DISTANCE_PROVIDERS` | `simulated` | Car distances derived from the straight line, with no vendor call and no budget, so staging runs never spend or exhaust Google's limits. Refused in production. The CEP is still geocoded by Google with the staging key, cached for 30 days. |

`FARMACIAS_SENTRY_DSN` for staging goes in the root-owned `hosted-staging.env`, the same DSN as production; the environment tag keeps the events apart.

Run `deploy/setup-distance.sh <commit>` once as root to install these pieces. Afterwards `farmafaro-deploy` deploys a tested commit to production:

```sh
farmafaro-build <40-character commit>
sudo farmafaro-release publish <first 7 characters>
sudo farmafaro-release activate production <first 7 characters>
sudo farmafaro-release status
```

`activate` restores the previous release if the service does not stay up. To roll back by hand, activate the previous release id. `sudo farmafaro-release prune` keeps the releases in use and the five newest others.
