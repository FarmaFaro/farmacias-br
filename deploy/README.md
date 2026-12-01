# FarmaFaro hosted MCP

The production resource is `https://mcp.farmafaro.com/mcp`. The hosted process binds to loopback and accepts the public hostname in the Host header. Its only routes are the MCP endpoint and its protected-resource metadata. Keep the apex and www records available for the web app.

## Identity

Use a dedicated WorkOS AuthKit production environment. Enable consumer Google and GitHub sign-in, allow eligible users to sign up, enable Client ID Metadata Documents and Dynamic Client Registration, and register the exact MCP URL as the default resource indicator. Verify that authorization-server discovery advertises S256. The server fetches WorkOS's public signing keys. Social provider secrets belong in WorkOS.

Set `FARMAFARO_AUTHKIT_ISSUER` to the HTTPS AuthKit origin in the root-owned `/etc/farmafaro/hosted.env`. Optionally set `FARMAFARO_OWNER_SUB` to the owner's verified WorkOS user ID to enable private workflows. Omitting the owner leaves all accounts with the public directory. New users receive an isolated MCP tool registry with the three retailer names. Private accounts and public accounts share no snapshot reading or writing surface. The service limits each verified subject to 60 MCP requests per minute in one process.

[WorkOS MCP integration](https://workos.com/docs/authkit/mcp) · [Access-token claims](https://workos.com/docs/authkit/connect/token-claims)

## Retailer data

| Source | Owner's private tools | Public tools in this release |
| --- | --- | --- |
| Drogasil | Catalog, reference price, participating branch inventory and purchase planning | Retailer name |
| Pague Menos | Catalog, location-aware fulfillment and purchase planning | Retailer name |
| Drogaria São Paulo | Catalog, location-aware fulfillment and purchase planning | Retailer name |

Before adding a public operation, record the source and permitted data fields, public display and caching terms, attribution requirements, and any rate limits. Verify every upstream that the operation can call, including the name resolver. A public product listing, an affiliate program listing, and access to branch inventory establish different things. Published evidence and outstanding partner requests are tracked in [the retailer access issue](https://github.com/FarmaFaro/drogasil-cli/issues/32).

## Installation and routing

1. Inventory the current release, service identities, environment file paths, scheduled jobs and persistent storage on the source machine. Back up SQLite using its online backup API. Validate the restored copy with `PRAGMA integrity_check` and compare table counts before switching clients. Handle environment files and snapshots as private data.
2. On the destination create a dedicated service account named `farmafaro` with home `/var/lib/farmafaro`. Put the tested checkout under `/opt/farmafaro/releases`, install the locked dependencies using `npm ci`, and run `npm test`. Point `/opt/farmafaro/current` and `/opt/farmafaro/node` at the tested release and Node runtime. Keep the release root-owned and the state directory writable by the service account. Configure source-specific inventory databases and monitoring from the source inventory.
3. Install the MCP service and tunnel units in this directory. The application uses port 8791. Store the dedicated tunnel credential at `/etc/farmafaro/tunnel-token` with root-only access, and install the cloudflared binary at `/opt/farmafaro/cloudflared`. Use a separate tunnel and a proxied CNAME for the MCP hostname.
4. During staging the new tunnel may return a maintenance 503. For activation route only the hostname and path expression `^(/mcp|/\.well-known/oauth-protected-resource(/mcp)?)$` to `http://127.0.0.1:8791`, preserving the public Host header. Finish with an HTTP 404 catch-all. Public traffic must never reach the private HTTP listener. Run systemctl daemon-reload and enable the hosted service and tunnel after configuring their files.
5. Check the challenge, look up its resource metadata, and complete the OAuth flow from Claude Desktop and ChatGPT for macOS. Check both personal and outside accounts. For each client verify tool discovery and invocation, restart the hosted unit, then verify again. Check all three pharmacy sources from the destination. The two partner checkout services can establish pickup without establishing a physical shelf count.
6. For the nightly presentation check, install the companion service and timer. Supply the monitoring environment in the root-owned `/etc/farmafaro/monitor.env`. Run the service once and check its exit status. Enable the destination timer when retiring the source schedule so only one host sends the nightly report.
7. Switch the installed connectors only after the new connection works. Keep the original service available for rollback during the cutover. Once clients and data are verified, stop the old dedicated service and tunnel reversibly, retest, and remove only the retired service's credentials, DNS record and tunnel. If a check fails, restore the old connection and the new tunnel's maintenance response. Keep a verified backup until recovery has been exercised.
