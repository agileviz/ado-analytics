# ado-analytics

The Cloudflare Worker that sits between the [AgileViz](https://agileviz.com)
Cycle Time app and the Azure DevOps Analytics API.

Browsers can't call `analytics.dev.azure.com` directly from a web app — the
Analytics OData API doesn't send CORS headers. This worker exists to bridge
that gap, and nothing more. It's open source because it is the only
server-side code that touches customer Azure DevOps data, and you shouldn't
have to take my word for what it does.

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/quality_gate?project=agileviz_ado-analytics)](https://sonarcloud.io/summary/new_code?id=agileviz_ado-analytics)

## What it does

1. Accepts a `GET /analytics?query=<odata-url>` request from an allowed
   origin, carrying the **user's own** Microsoft Entra Bearer token.
2. Verifies the target URL is on `https://analytics.dev.azure.com/`.
3. Checks the user's AgileViz license via a
   [Service Binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/)
   to a private license service (see below).
4. Forwards the request to Azure DevOps with the user's token and streams
   the response straight back to the browser.

## What it deliberately does not do

- **No storage.** Work item data passes through and is gone. There is no KV,
  no D1, no R2, no queue — check `wrangler.toml`.
- **No logging of payloads.** Response bodies are streamed, not read.
- **No credentials of its own.** Azure DevOps only ever sees the requesting
  user's token, so the worker can never read more than that user could.
- **Method and origin restricted.** GET only, origin allowlist via
  `CORS_ALLOWED`.

## The license check

The license service is private (it handles billing), but the seam is visible
here: the worker sends the user's email, Azure DevOps org name, and timezone
to the binding, and gets back an allow/deny with license metadata that is
surfaced to the app via `X-License-*` response headers. If the license call
fails, the request fails closed with a 502.

If you're deploying this worker for your own use, replace the `[[services]]`
block in `wrangler.toml` with your own license service — or remove the block
and the license-check section in `src/index.js` entirely.

## Local development

```bash
npm install
npm run dev          # wrangler dev on localhost:8787
```

Create a `.dev.vars` file for local settings (never commit it):

```
CORS_ALLOWED = "http://localhost:1313"
ENVIRONMENT = "development"
```

`ENVIRONMENT=development` skips the license check. Optionally set
`AZURE_PAT` (plus `AZURE_PAT_NAME` for a startup log hint) to authenticate
with a personal access token instead of a Bearer token during development.

## Deploy

```bash
npm run deploy       # wrangler deploy --env=agileviz
```

Adjust the `[env.agileviz]` route and service binding in `wrangler.toml`
for your own zone before deploying.

## License

MIT — see [LICENSE](LICENSE). Security reports: see [SECURITY.md](SECURITY.md).
