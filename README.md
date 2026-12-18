# sentry-github-bridge

A Cloudflare Worker that receives **Sentry Internal Integration** webhooks and opens a **GitHub Issue** in the right repository for each new Sentry issue (`issue.created`).

```
Sentry ──(signed webhook)──▶ Worker (lively-wind-2436) ──(REST API)──▶ GitHub Issues
```

- Verifies `Sentry-Hook-Signature` (HMAC-SHA256, constant-time) → `401` if missing/invalid.
- Only `Sentry-Hook-Resource: issue` + `action: "created"` opens an issue. Everything else (`resolved`, `assigned`, `ignored`, other resources, …) returns `200 {"status":"ignored", ...}`, so nothing is duplicated.
- Strict routing: each Sentry project slug maps to exactly one repo. **Unknown slugs never fall back to a default repo**; they return `200 {"status":"unmapped_project","project":...}` and log a warning.
- If GitHub rejects a label, the issue is retried without it, so the issue still gets opened.

## Layout

| File | Purpose |
| --- | --- |
| `src/index.ts` | HTTP entrypoint: raw body, signature check, event filtering, responses |
| `src/sentry.ts` | HMAC-SHA256 verification and `issue` payload extraction |
| `src/config.ts` | Project slug → repo + labels routing table, `PROJECT_ROUTES_JSON` override |
| `src/github.ts` | GitHub issue creation, title/body formatting, label-retry logic |
| `wrangler.jsonc` | Worker config; declares required secrets |

No runtime dependencies: only Web APIs (`crypto.subtle`, `fetch`).

## Routing table

| Sentry project slug | GitHub repo | Labels |
| --- | --- | --- |
| `eagle-taxi` | `Hoodk123/eagle-taxi` | `bug`, `sentry`, `eagle-taxi` |
| `vibekgl` | `Hoodk123/VibeKGL` | `bug`, `sentry`, `vibekgl` |
| `church-operations` | `Hoodk123/church-operations` | `bug`, `sentry`, `church-operations` |
| `ledgerlens` | `Hoodk123/LedgerLens` | `bug`, `sentry`, `ledgerlens` |

Slugs are trimmed and lowercased before lookup.

### Adding a new project (the usual workflow)

Every time you want a new project to send its errors to GitHub:

1. **Create/choose the project in Sentry** and note its slug (Project Settings → General → *Name/slug*).
2. **Add a route**, either way:
   - **In code** (recommended, versioned): add a line to `BASE_ROUTES` in [`src/config.ts`](src/config.ts) and push. Builds redeploys automatically.
     ```ts
     "my-app": { repo: "Hoodk123/my-app", labels: ["bug", "sentry", "my-app"] },
     ```
   - **Without a deploy of code**: set the `PROJECT_ROUTES_JSON` variable (see below).
3. **Give the GitHub token access to that repo** (fine-grained PAT → *Repository access* → add the repo, *Issues: Read and write*).
4. **Make sure the Sentry integration sees the project** (internal integrations are org-wide, so this is usually automatic).
5. Trigger a test error and check that the issue appears.

### `PROJECT_ROUTES_JSON` (optional)

A JSON object merged over the built-in table. Same slug → override; `null` → disable that slug.

```json
{
  "my-app": { "repo": "Hoodk123/my-app", "labels": ["bug", "sentry", "my-app"] },
  "ledgerlens": { "repo": "Hoodk123/LedgerLens", "labels": ["bug", "sentry"] },
  "vibekgl": null
}
```

Invalid JSON or invalid entries are logged and ignored; the built-in routes still apply.

## Local development

Requires Node 18+.

```powershell
npm install
```

```powershell
Copy-Item .dev.vars.example .dev.vars
```

Edit `.dev.vars` (git-ignored) with real values:

```
GITHUB_TOKEN=github_pat_...
SENTRY_CLIENT_SECRET=...
```

```powershell
npm run dev
```

The Worker listens on `http://localhost:8787`. `GET /health` returns `{"status":"ok"}`.

Other scripts: `npm run typecheck`, `npm run check` (typecheck + dry-run bundle).

To send a signed test webhook locally (PowerShell):

```powershell
$secret = "your-client-secret"; $body = '{"action":"created","data":{"issue":{"id":"1","shortId":"LEDGERLENS-1","title":"Test error","culprit":"app.js in main","level":"error","web_url":"https://sentry.io/","project":{"slug":"ledgerlens","name":"LedgerLens"}}}}'; $hmac = [System.Security.Cryptography.HMACSHA256]::new([Text.Encoding]::UTF8.GetBytes($secret)); $sig = -join ($hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes($body)) | ForEach-Object { $_.ToString("x2") }); Invoke-RestMethod -Method Post -Uri http://localhost:8787 -ContentType "application/json" -Headers @{ "Sentry-Hook-Resource" = "issue"; "Sentry-Hook-Signature" = $sig } -Body $body
```

> This creates a real issue in the target repo if `GITHUB_TOKEN` is valid.

## Deploying on Cloudflare

The Worker is named **`lively-wind-2436`** (the `name` in `wrangler.jsonc` must match the dashboard Worker).

### 1. Secrets

Cloudflare dashboard → **Workers & Pages** → **lively-wind-2436** → **Settings** → **Variables and Secrets** → **Add**:

| Name | Type | Value |
| --- | --- | --- |
| `GITHUB_TOKEN` | **Secret** | GitHub fine-grained PAT, *Issues: Read and write* on the routed repos (add *Metadata: Read*, which GitHub requires) |
| `SENTRY_CLIENT_SECRET` | **Secret** | The Sentry integration's **Client Secret** |
| `PROJECT_ROUTES_JSON` | Text (optional) | See above |

Or from the CLI:

```powershell
npx wrangler secret put GITHUB_TOKEN
```

```powershell
npx wrangler secret put SENTRY_CLIENT_SECRET
```

Both are listed under `secrets.required` in `wrangler.jsonc`, so a deploy or `wrangler dev` without them fails early instead of running half-configured.

> Note: if you set `PROJECT_ROUTES_JSON` in the dashboard, don't also add a `vars` block to `wrangler.jsonc`, or deploys will overwrite the dashboard value.

### 2. Automatic deploys from GitHub (Workers Builds)

Dashboard → **lively-wind-2436** → **Settings** → **Builds** → **Connect** → pick the GitHub repo `sentry-github-bridge`:

- Production branch: `main`
- Build command: *(leave empty, or `npm run typecheck`)*
- Deploy command: `npx wrangler deploy`
- Root directory: `/`

Every push to `main` now deploys automatically.

### 3. Sentry Internal Integration

Sentry → **Settings** → **Developer Settings** → **Custom Integrations** → **Create New Integration** → **Internal Integration**:

1. **Name**: `GitHub Bridge`
2. **Webhook URL**: `https://lively-wind-2436.<your-subdomain>.workers.dev/` (copy from the Worker's overview page)
3. **Alert Rule Action**: off (not needed)
4. **Permissions**: *Issue & Event → Read*
5. **Webhooks**: tick **issue** (this sends `created`, `resolved`, `assigned`, `ignored`, … — only `created` acts)
6. **Save**, then copy the **Client Secret** into the `SENTRY_CLIENT_SECRET` secret.

Check deliveries under the integration's **Dashboard / Request log**, and Worker logs under **lively-wind-2436 → Logs**.

## Responses

| Situation | HTTP | Body |
| --- | --- | --- |
| Missing/invalid signature | 401 | `{"status":"error","error":"unauthorized"}` |
| Not `issue` / not `created` | 200 | `{"status":"ignored","resource":"issue","action":"resolved"}` |
| Unmapped project | 200 | `{"status":"unmapped_project","project":"foo"}` |
| Issue created | 201 | `{"status":"created","repo":"...","issue_number":12,"issue_url":"..."}` (+ `dropped_labels` if any) |
| Bad JSON / malformed issue | 400 | `{"status":"error",...}` |
| GitHub failure | 502 | `{"status":"error","error":"github_request_failed","github_status":403}` |

## Security

- No secrets in source or config; `.dev.vars` / `.env*` are git-ignored.
- The body is authenticated **before** it is parsed.
- Tokens, secrets and authorization headers are never logged or returned.
