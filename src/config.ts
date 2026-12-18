/**
 * Strict Sentry project slug -> GitHub repository routing.
 *
 * Only slugs listed here (or added via PROJECT_ROUTES_JSON) are ever routed.
 * There is deliberately NO default/fallback repository.
 */

export interface Route {
  /** "owner/repo" */
  repo: string;
  labels: string[];
}

export type RouteTable = Readonly<Record<string, Route>>;

/** Built-in allowlist. Add a new project here (or via PROJECT_ROUTES_JSON). */
const BASE_ROUTES: RouteTable = {
  "eagle-taxi": { repo: "Hoodk123/eagle-taxi", labels: ["bug", "sentry", "eagle-taxi"] },
  vibekgl: { repo: "Hoodk123/VibeKGL", labels: ["bug", "sentry", "vibekgl"] },
  "church-operations": {
    repo: "Hoodk123/church-operations",
    labels: ["bug", "sentry", "church-operations"],
  },
  ledgerlens: { repo: "Hoodk123/LedgerLens", labels: ["bug", "sentry", "ledgerlens"] },
};

const REPO_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

export function normalizeSlug(slug: unknown): string {
  return typeof slug === "string" ? slug.trim().toLowerCase() : "";
}

function toRoute(slug: string, value: unknown): Route | null {
  if (!value || typeof value !== "object") return null;
  const { repo, labels } = value as { repo?: unknown; labels?: unknown };
  if (typeof repo !== "string" || !REPO_PATTERN.test(repo.trim())) {
    console.warn(`PROJECT_ROUTES_JSON: invalid repo for "${slug}", entry skipped`);
    return null;
  }
  const cleanLabels = Array.isArray(labels)
    ? [...new Set(labels.filter((l): l is string => typeof l === "string").map((l) => l.trim()).filter(Boolean))]
    : [];
  return { repo: repo.trim(), labels: cleanLabels };
}

// Cache the merged table per isolate, keyed by the raw override string.
let cache: { key: string | undefined; table: RouteTable } | null = null;

/**
 * Returns BASE_ROUTES merged with entries from PROJECT_ROUTES_JSON.
 * Override entries replace base entries with the same (normalized) slug.
 * An entry set to `null` removes that slug from routing.
 * Invalid JSON is logged and ignored (base routes still apply).
 */
export function getRoutes(overrideJson: string | undefined): RouteTable {
  if (cache && cache.key === overrideJson) return cache.table;

  const table: Record<string, Route> = { ...BASE_ROUTES };
  if (overrideJson && overrideJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(overrideJson);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("must be a JSON object");
      }
      for (const [rawSlug, value] of Object.entries(parsed as Record<string, unknown>)) {
        const slug = normalizeSlug(rawSlug);
        if (!slug) continue;
        if (value === null) {
          delete table[slug];
          continue;
        }
        const route = toRoute(slug, value);
        if (route) table[slug] = route;
      }
    } catch (err) {
      console.error(`PROJECT_ROUTES_JSON ignored: ${(err as Error).message}`);
    }
  }

  const frozen = Object.freeze(table);
  cache = { key: overrideJson, table: frozen };
  return frozen;
}

export function resolveRoute(slug: string, overrideJson: string | undefined): Route | null {
  const routes = getRoutes(overrideJson);
  return Object.prototype.hasOwnProperty.call(routes, slug) ? routes[slug] ?? null : null;
}
