/**
 * Pure text transforms for producing a PUBLIC copy of a crawler DB (scripts/sanitizeDb.ts).
 * Kept here, not in the script, so they are unit-testable in isolation.
 *
 * The central one is maskJsonBodyPreservingSignals: it makes an HTTP response body UNREADABLE while
 * preserving EXACTLY the signals the HTTP detector reads from a body — so `npm run run-demo` on a
 * sanitized DB still re-derives the same findings. The detector (see responseEvaluate.ts / httpGuards.ts)
 * never inspects a body's human-readable content; it only uses status, byte length, JSON shape
 * (top-level key count), emptiness, error-envelope control fields, and equality between two bodies
 * (isIdenticalResponse / canonicalResponseKey). We keep structure, keys, numbers, booleans, null and
 * array lengths; we replace each STRING leaf with a deterministic token of the SAME byte length
 * (so length, non-emptiness and — crucially — equality/inequality across bodies are preserved); and we
 * keep the few top-level control string values the error-envelope guard matches literally.
 */
import { createHmac } from 'node:crypto';

export const SECRET_HEADER_KEYS = [
  'cookie', 'set-cookie', 'authorization', 'proxy-authorization', 'x-csrf-token', 'x-xsrf-token',
  // Vendor trace context: base64 blobs (eyJ...) carrying account/trace ids — not auth, but redacted
  // so a reviewer grepping the public dataset for tokens finds nothing left behind.
  'newrelic', 'x-newrelic-id', 'traceparent', 'tracestate', 'auth0-client',
  // Bearer-equivalent credentials under vendor-specific names: a single one of these is enough to
  // replay the operator's authenticated session, so the key list must not be limited to `authorization`.
  'x-apitoken', 'x-api-key', 'apikey', 'api-key', 'x-auth-token', 'x-access-token', 'x-session-token',
  'x-session-id', 'x-amz-security-token', 'x-goog-api-key',
  // Pseudonymous device/visitor ids: they identify the operator's browser across sites and carry no
  // research value, so they go too.
  'anonymousid', 'x-browser-id', 'x-device-id', 'sentry-trace', 'baggage',
];

// Top-level keys whose string value isErrorEnvelopeResponse reads literally (status regex) or whose
// truthiness it checks — preserved verbatim; they are never personal data.
const CONTROL_KEYS = new Set(['error', 'success', 'ok', 'status']);

const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]+)?/g;

// Credentials recognisable by their own prefix, wherever they sit: a React store, a URL, a DOM text.
// Scrubbed by shape because no identity list can predict them — a Stripe client secret (`cs_live_…`)
// reached the page state during a real checkout and still authorises reads on that PaymentIntent.
const SECRET_VALUE_RE: RegExp[] = [
  /\b(?:cs|sk|rk|whsec)_(?:live|test)_[A-Za-z0-9_]{8,}/g,   // Stripe client/secret/restricted keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,                           // GitHub tokens
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,                        // Slack tokens
];

/**
 * Deterministic ASCII token of the same byte length as `s` (so body length is preserved). ONE hash per
 * string, then repeat the hex to the needed length — the fill must be O(length), not O(length) hashes:
 * a long string leaf (a base64 asset, a lesson paragraph) would otherwise do thousands of hashes and make
 * masking a multi-GB table take hours. Collision-resistant enough for our only need (distinct strings ->
 * distinct tokens, equal -> equal): two strings collide only on a full SHA-256 collision.
 */
function tokenOfSameLength({ s, salt }: { s: string; salt: string }): string {
  const want = Buffer.byteLength(s, 'utf8');
  if (want === 0) return '';
  const seed = createHmac('sha256', salt).update(s).digest('hex'); // 64 ASCII hex chars, one hash
  if (want <= seed.length) return seed.slice(0, want);
  return seed.repeat(Math.ceil(want / seed.length)).slice(0, want); // hex is ASCII => byte length == want
}

function maskValue({ v, salt, key, topLevel }: { v: unknown; salt: string; key?: string; topLevel: boolean }): unknown {
  if (typeof v === 'string') {
    if (v.length === 0) return v;
    if (topLevel && key !== undefined && CONTROL_KEYS.has(key.toLowerCase())) return v; // guard reads it literally
    return tokenOfSameLength({ s: v, salt });
  }
  if (Array.isArray(v)) return v.map((e) => maskValue({ v: e, salt, topLevel: false }));
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = maskValue({ v: val, salt, key: k, topLevel });
    }
    return out;
  }
  return v; // number, boolean, null: preserved (equality + error-envelope zero-ness + emptiness checks)
}

export function maskJsonBodyPreservingSignals({ body, salt }: { body: string; salt: string }): string {
  if (!body) return body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Non-JSON (HTML / RSC / plain text): the detector uses it only by byte length and raw equality.
    // A same-length deterministic token preserves both and destroys the readable content.
    return tokenOfSameLength({ s: body, salt });
  }
  const masked = maskValue({ v: parsed, salt, topLevel: true });
  return JSON.stringify(masked);
}

/** Redact the values of secret headers in a JSON header map, keeping the keys (so the shape survives). */
export function redactHeaderValues({ json, keys }: { json: string; keys: string[] }): string {
  if (!json) return json;
  let obj: unknown;
  try { obj = JSON.parse(json); } catch { return json; }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return json;
  const lc = new Set(keys.map((k) => k.toLowerCase()));
  let changed = false;
  for (const k of Object.keys(obj as Record<string, unknown>)) {
    if (lc.has(k.toLowerCase())) { (obj as Record<string, unknown>)[k] = '<redacted>'; changed = true; }
  }
  return changed ? JSON.stringify(obj) : json;
}

/**
 * Apply literal [from, to] replacements (longest `from` first, so a full email is replaced before its
 * bare local part), then optional regex replacements (for identity the caller can only match by pattern —
 * app-generated handles derived from the operator's name), then redact any standalone JWT. The
 * caller owns the identity lists so the transform stays a pure, testable string op; credentials that
 * announce themselves by shape (JWTs, Stripe/GitHub/Slack tokens) are redacted here, with no list.
 * Deliberately NOT a generic email/name regex: a surname can also be a common word in the apps' lesson content, so the name pattern
 * the caller passes must be anchored on the given name (given+surname), never the bare surname alone.
 */
export function scrubIdentity({ text, replacements, regexReplacements = [], redactJwt = true }: {
  text: string; replacements: Array<[string, string]>; regexReplacements?: Array<[RegExp, string]>; redactJwt?: boolean;
}): string {
  if (!text) return text;
  let out = text;
  for (const [from, to] of [...replacements].sort((a, b) => b[0].length - a[0].length)) {
    if (from) out = out.split(from).join(to);
  }
  for (const [re, to] of regexReplacements) out = out.replace(re, to);
  if (redactJwt) out = out.replace(JWT_RE, '<redacted-jwt>');
  for (const re of SECRET_VALUE_RE) out = out.replace(re, '<redacted-secret>');
  return out;
}
