/**
 * GitHub REST API issue creation with resilient label handling.
 */
import type { Route } from "./config";
import type { SentryIssue } from "./sentry";

const GITHUB_API = "https://api.github.com";
const USER_AGENT = "Hoodk123-sentry-github-bridge";
const TITLE_MAX = 256;

export interface CreatedIssue {
  number: number;
  url: string;
  droppedLabels: string[];
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Truncates by code points so a surrogate pair is never split. */
export function formatTitle(title: string): string {
  const full = `[Sentry] ${title.replace(/\s+/g, " ").trim()}`;
  const chars = Array.from(full);
  return chars.length <= TITLE_MAX ? full : chars.slice(0, TITLE_MAX - 1).join("") + "…";
}

const md = (s: string) => s.replace(/[`|]/g, (c) => `\\${c}`);

export function formatBody(issue: SentryIssue): string {
  const rows: [string, string | undefined][] = [
    ["Short ID", issue.shortId],
    ["Issue ID", issue.id],
    ["Project", issue.projectName ? `${issue.projectName} (\`${issue.projectSlug}\`)` : `\`${issue.projectSlug}\``],
    ["Culprit", issue.culprit && `\`${md(issue.culprit)}\``],
    ["Level", issue.level],
    ["Environment", issue.environment],
    ["Platform", issue.platform],
    ["First seen", issue.firstSeen],
  ];
  const table = rows
    .filter((r): r is [string, string] => !!r[1])
    .map(([k, v]) => `| ${k} | ${v} |`)
    .join("\n");

  return [
    "## Sentry issue",
    "",
    `**${md(issue.title)}**`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    table,
    "",
    issue.webUrl ? `🔗 **[View in Sentry](${issue.webUrl})**` : "_No Sentry link was included in the webhook._",
    "",
    "---",
    `<sub>Opened automatically by sentry-github-bridge · sentry-issue-id: ${issue.id}</sub>`,
  ].join("\n");
}

interface GitHubValidationError {
  resource?: string;
  field?: string;
  code?: string;
  value?: unknown;
}

/**
 * If a 422 response is about labels, returns the labels that should be dropped.
 * Returns null when the error is not label-related.
 */
function labelsToDrop(errorBody: unknown, labels: string[]): string[] | null {
  if (!errorBody || typeof errorBody !== "object") return null;
  const errors = (errorBody as { errors?: GitHubValidationError[] }).errors;
  const message = String((errorBody as { message?: unknown }).message ?? "");
  const labelErrors = Array.isArray(errors)
    ? errors.filter((e) => e && (e.resource === "Label" || e.field === "labels"))
    : [];
  if (labelErrors.length === 0 && !/label/i.test(message)) return null;

  const named = labelErrors
    .map((e) => e.value)
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .filter((v): v is string => typeof v === "string" && labels.includes(v));
  // If GitHub names the bad labels, drop just those; otherwise drop them all.
  return named.length ? [...new Set(named)] : [...labels];
}

async function postIssue(token: string, repo: string, payload: object): Promise<Response> {
  return fetch(`${GITHUB_API}/repos/${repo}/issues`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": USER_AGENT,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** Safe, short description of a GitHub error (never includes request headers). */
function describe(res: Response, body: unknown): string {
  const msg = body && typeof body === "object" ? (body as { message?: unknown }).message : undefined;
  return `GitHub ${res.status}${typeof msg === "string" ? `: ${msg.slice(0, 200)}` : ""}`;
}

export async function createGitHubIssue(token: string, route: Route, issue: SentryIssue): Promise<CreatedIssue> {
  const base = { title: formatTitle(issue.title), body: formatBody(issue) };
  let labels = [...route.labels];
  const dropped: string[] = [];

  // At most: initial attempt + one retry with offending labels removed + one with no labels.
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await postIssue(token, route.repo, labels.length ? { ...base, labels } : base);
    if (res.ok) {
      const data = (await readJson(res)) as { number?: number; html_url?: string } | null;
      return { number: data?.number ?? 0, url: data?.html_url ?? "", droppedLabels: dropped };
    }

    const body = await readJson(res);
    const toDrop = res.status === 422 && labels.length ? labelsToDrop(body, labels) : null;
    if (!toDrop) throw new GitHubError(res.status, describe(res, body));

    console.warn(`Labels rejected by ${route.repo}, retrying without: ${toDrop.join(", ")}`);
    dropped.push(...toDrop);
    labels = labels.filter((l) => !toDrop.includes(l));
  }
  throw new GitHubError(422, "GitHub rejected issue creation after label retries");
}
