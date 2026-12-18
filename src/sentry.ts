/**
 * Sentry webhook helpers: signature verification and payload extraction.
 */

const encoder = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
      "verify",
    ]);
    keyCache.clear(); // only ever keep the current secret
    keyCache.set(secret, key);
  }
  return key;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length !== 64 || !/^[0-9a-fA-F]+$/.test(hex)) return null; // SHA-256 = 32 bytes
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Verifies `Sentry-Hook-Signature` (hex HMAC-SHA256 of the raw body, keyed by
 * the integration's client secret). Uses crypto.subtle.verify, which performs
 * a constant-time comparison.
 */
export async function verifySentrySignature(
  rawBody: ArrayBuffer,
  signatureHeader: string | null,
  secret: string,
): Promise<boolean> {
  if (!signatureHeader || !secret) return false;
  const sig = hexToBytes(signatureHeader.trim());
  if (!sig) return false;
  try {
    return await crypto.subtle.verify("HMAC", await importKey(secret), sig, rawBody);
  } catch {
    return false;
  }
}

export interface SentryIssue {
  id: string;
  shortId?: string;
  title: string;
  culprit?: string;
  level?: string;
  environment?: string;
  platform?: string;
  status?: string;
  firstSeen?: string;
  webUrl?: string;
  projectSlug: string;
  projectName?: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : undefined;

/** Finds an environment value from a Sentry tags array ([{key,value}] or [[k,v]]). */
function envFromTags(tags: unknown): string | undefined {
  if (!Array.isArray(tags)) return undefined;
  for (const t of tags) {
    if (Array.isArray(t) && t[0] === "environment") return str(t[1]);
    if (isObj(t) && t.key === "environment") return str(t.value);
  }
  return undefined;
}

/**
 * Extracts the fields we need from an `issue` webhook payload
 * (`{ action, data: { issue: {...} } }`). Returns null if malformed.
 */
export function extractIssue(payload: unknown): SentryIssue | null {
  if (!isObj(payload) || !isObj(payload.data) || !isObj(payload.data.issue)) return null;
  const issue = payload.data.issue;
  const project = isObj(issue.project) ? issue.project : {};

  const id = str(issue.id);
  const projectSlug = str(project.slug);
  if (!id || !projectSlug) return null;

  const metadata = isObj(issue.metadata) ? issue.metadata : {};
  const title = str(issue.title) ?? str(metadata.title) ?? str(metadata.value) ?? "Untitled Sentry issue";

  return {
    id,
    shortId: str(issue.shortId),
    title,
    culprit: str(issue.culprit),
    level: str(issue.level),
    environment: str(issue.environment) ?? envFromTags(issue.tags),
    platform: str(issue.platform) ?? str(project.platform),
    status: str(issue.status),
    firstSeen: str(issue.firstSeen),
    webUrl: str(issue.web_url) ?? str(issue.permalink),
    projectSlug,
    projectName: str(project.name),
  };
}
