/**
 * sentry-github-bridge: Sentry `issue.created` webhooks -> GitHub Issues.
 */
import { normalizeSlug, resolveRoute } from "./config";
import { createGitHubIssue, GitHubError } from "./github";
import { extractIssue, verifySentrySignature } from "./sentry";

export interface Env {
  GITHUB_TOKEN: string;
  SENTRY_CLIENT_SECRET: string;
  PROJECT_ROUTES_JSON?: string;
}

const MAX_BODY_BYTES = 1024 * 1024; // Sentry issue payloads are far smaller.

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.SENTRY_CLIENT_SECRET || !env.GITHUB_TOKEN) {
    console.error("Missing GITHUB_TOKEN or SENTRY_CLIENT_SECRET binding");
    return json({ status: "error", error: "server_misconfigured" }, 500);
  }

  const declaredLength = Number(request.headers.get("Content-Length") ?? 0);
  if (declaredLength > MAX_BODY_BYTES) return json({ status: "error", error: "payload_too_large" }, 413);

  // 1. Raw body first: the signature is computed over the exact bytes.
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) return json({ status: "error", error: "payload_too_large" }, 413);

  // 2. Signature check.
  const valid = await verifySentrySignature(raw, request.headers.get("Sentry-Hook-Signature"), env.SENTRY_CLIENT_SECRET);
  if (!valid) return json({ status: "error", error: "unauthorized" }, 401);

  // 3. Parse only after authentication.
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return json({ status: "error", error: "invalid_json" }, 400);
  }

  const resource = (request.headers.get("Sentry-Hook-Resource") ?? "").trim().toLowerCase();
  const action =
    payload && typeof payload === "object" && typeof (payload as { action?: unknown }).action === "string"
      ? (payload as { action: string }).action
      : null;

  // 4. Only issue.created opens a GitHub issue; everything else is acknowledged.
  if (resource !== "issue" || action !== "created") {
    return json({ status: "ignored", resource: resource || null, action });
  }

  const issue = extractIssue(payload);
  if (!issue) return json({ status: "error", error: "malformed_issue_payload" }, 400);

  // 5. Strict routing, no fallback repository.
  const project = normalizeSlug(issue.projectSlug);
  const route = resolveRoute(project, env.PROJECT_ROUTES_JSON);
  if (!route) {
    console.warn(`Unmapped Sentry project slug "${project}" (issue ${issue.shortId ?? issue.id}); not routed`);
    return json({ status: "unmapped_project", project });
  }

  // 6. Create the GitHub issue.
  try {
    const created = await createGitHubIssue(env.GITHUB_TOKEN, route, issue);
    console.log(`Created ${route.repo}#${created.number} for Sentry ${issue.shortId ?? issue.id}`);
    return json(
      {
        status: "created",
        project,
        repo: route.repo,
        issue_number: created.number,
        issue_url: created.url,
        ...(created.droppedLabels.length ? { dropped_labels: created.droppedLabels } : {}),
      },
      201,
    );
  } catch (err) {
    const status = err instanceof GitHubError ? err.status : 0;
    const message = err instanceof Error ? err.message : "unknown error";
    console.error(`GitHub issue creation failed for ${route.repo} (Sentry ${issue.shortId ?? issue.id}): ${message}`);
    // 502 so the failure is visible in Sentry's webhook delivery log.
    return json({ status: "error", error: "github_request_failed", project, repo: route.repo, github_status: status }, 502);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (request.method === "GET" && (pathname === "/" || pathname === "/health")) {
      return json({ status: "ok", service: "sentry-github-bridge" });
    }
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ status: "error", error: "method_not_allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json; charset=utf-8", Allow: "GET, POST" },
      });
    }

    try {
      return await handleWebhook(request, env);
    } catch (err) {
      console.error(`Unhandled error: ${err instanceof Error ? err.message : "unknown"}`);
      return json({ status: "error", error: "internal_error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
