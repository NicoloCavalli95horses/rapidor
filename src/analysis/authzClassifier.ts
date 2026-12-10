import { pipeline } from '@huggingface/transformers';
import type { PropDiff } from './responseEvaluate';
import type { AuthzClassificationStore } from '../db/AuthzClassificationStore';
import { EntitlementPolarity, type Polarity } from './entitlementPolarity';

/**
 * Port of RAPIDOR's extension-only offscreen classifier (react-devtools-extensions/src/offscreen/
 * offscreen.js): the same sentence-embedding model and the same 4 concept sentences verbatim. Runs
 * directly in Node here; @huggingface/transformers works the same way server-side, so no browser/
 * offscreen-document plumbing is needed at all.
 *
 * THRESHOLD is lowered from RAPIDOR's 0.33 to 0.30 to catch a bare single-word entitlement flag whose
 * framed form sits just under — ejoy's `lock` (`whether lock` = 0.307), the sole authz signal of its
 * paid-lesson diff (`lock: false -> true`). That is only safe because the authz gate now scopes the diff
 * to the SWAPPED RESOURCE's own subtree (CandidateEvaluator.authzGate): the generic nav/identity keys a
 * lower threshold would otherwise let through (`user`, `feature`, `available`) sit OUTSIDE the swapped
 * id's object and are filtered before classification. It is applied at READ time (recomputed from the
 * cached score), so changing it needs no CLASSIFIER_VERSION bump — the persisted scores stay valid.
 */
const AUTHZ_CONCEPTS = [
  "permissions and access control: user roles, permissions, and access rights determine whether a user can access, use, or is blocked from using a feature or resource",
  "feature gating and availability: features or content can be free, paid, premium, locked, unlocked, blocked, or available depending on the user's permissions and authorization",
  "subscription and access tiers: free and premium subscriptions, paid plans, and membership levels determine access to locked or unlocked features and content",
  "entitlements and usage limitations: user entitlements, credits, quotas, and usage limits determine whether a feature or resource is available, accessible, locked, unlocked, or blocked",
];

const THRESHOLD = 0.30;
const MODEL = 'Xenova/all-MiniLM-L6-v2';

type FeatureExtractor = (text: string | string[], opts: { pooling: 'mean'; normalize: boolean }) =>
  Promise<{ dims: number[]; data: Float32Array | number[] }>;

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

export class AuthzClassifier {
  private extractor?: Promise<FeatureExtractor>;
  private conceptEmbeddings?: Float32Array[];
  // L1 (in-memory, this process) in front of the store's L2 (SQLite, survives across runs/sites)
  private cache = new Map<string, { score: number; isAuthZRelevant: boolean }>();
  // The DIRECTION of an entitlement term (NLI) — relevance stays this class's MiniLM verdict.
  private polarityModel: EntitlementPolarity;

  constructor(private store: AuthzClassificationStore) {
    this.polarityModel = new EntitlementPolarity(store);
  }

  /** Sign (+1 restricts, -1 grants) and confidence of an entitlement term. See EntitlementPolarity. */
  polarity(term: string): Promise<Polarity> {
    return this.polarityModel.score(normalizeKey(term));
  }

  private getExtractor(): Promise<FeatureExtractor> {
    this.extractor ??= pipeline('feature-extraction', MODEL) as unknown as Promise<FeatureExtractor>;
    return this.extractor;
  }

  private async getConceptEmbeddings(): Promise<Float32Array[]> {
    if (this.conceptEmbeddings) return this.conceptEmbeddings;
    const extractor = await this.getExtractor();
    const output = await extractor(AUTHZ_CONCEPTS, { pooling: 'mean', normalize: true });
    const dim = output.dims.at(-1) as number;
    this.conceptEmbeddings = AUTHZ_CONCEPTS.map((_, i) => Float32Array.from(output.data.slice(i * dim, (i + 1) * dim)));
    return this.conceptEmbeddings;
  }

  async classify(key: string): Promise<{ score: number; isAuthZRelevant: boolean }> {
    // Two normalizations, both measured to raise recall with zero new false positives (across the real
    // authz keys + values of pimsleur/busuu/lingualeo), and neither a hand-maintained list of "authz"
    // keys:
    //  1. Embed the key as WORDS, not one opaque identifier. `isLessonUnlocked` glued together reads as
    //     noise (0.157); split to "is lesson unlocked" it scores 0.431. camelCase/snake/kebab split.
    //  2. Frame it as a yes/no condition ("whether ..."), which is how authorization fields actually
    //     read ("is this unlocked/available?"). This lifts the ambiguous single-word flags the split
    //     alone can't help — `available` 0.234 -> 0.405 — while 12 negative keys and 8 id-like values
    //     all stay well below threshold.
    // The DB store is a pure function of (key, embedding logic), so its key carries CLASSIFIER_VERSION:
    // changing the normalization/framing above bumps the version, and every stale row a previous run
    // wrote is bypassed instead of being returned (a single-word key like `available` normalizes to
    // itself, so without the version it would re-hit its old pre-split score). The in-memory cache is
    // per-process (one logic version), so it stays keyed by the normalized form — which is also what
    // tests pre-seed to skip loading the model.
    const norm = normalizeKey(key);
    // Live policy, like THRESHOLD: a term whose any WORD is in NON_AUTHZ_TERMS is never authz-relevant,
    // without touching the persisted score (so no CLASSIFIER_VERSION bump) and without loading the model.
    if (norm.split(' ').some(isNonAuthzWord)) return { score: 0, isAuthZRelevant: false };
    const storeKey = `${CLASSIFIER_VERSION}:${norm}`;
    // THRESHOLD is applied at READ time (recomputed from the stored score), so lowering/raising it takes
    // effect on already-cached scores without a CLASSIFIER_VERSION bump — only the SCORE is a function of
    // the embedding logic, the boolean is live policy.
    const cached = this.cache.get(norm) ?? this.store.get(storeKey);
    if (cached) {
      const result = { score: cached.score, isAuthZRelevant: cached.score >= THRESHOLD };
      this.cache.set(norm, result);
      return result;
    }

    const extractor = await this.getExtractor();
    const concepts = await this.getConceptEmbeddings();
    const output = await extractor(`whether ${norm}`, { pooling: 'mean', normalize: true });
    const dim = output.dims.at(-1) as number;
    const embedding = Float32Array.from(output.data.slice(0, dim));

    const score = Math.max(...concepts.map((c) => dot(embedding, c)));
    const result = { score, isAuthZRelevant: score >= THRESHOLD };
    this.cache.set(norm, result);
    this.store.set(storeKey, result);
    return result;
  }
}

/**
 * Words that read like access control to the embedding model but never mark a PAID / higher-privilege resource
 */
const NON_AUTHZ_TERMS = new Set(['privacy', 'feature', 'service']);

/**
 * True when a normalized word is a NON_AUTHZ term or its simple English plural, so one singular entry
 * covers the plural (`services` -> `service`, `categories` -> `category`). Suffix-only: `featured` does
 * not end in s/es/ies, so it never collapses to `feature`.
 */
function isNonAuthzWord(w: string): boolean {
  if (NON_AUTHZ_TERMS.has(w)) return true;
  if (w.endsWith('ies') && NON_AUTHZ_TERMS.has(`${w.slice(0, -3)}y`)) return true;
  if (w.endsWith('es') && NON_AUTHZ_TERMS.has(w.slice(0, -2))) return true;
  if (w.endsWith('s') && NON_AUTHZ_TERMS.has(w.slice(0, -1))) return true;
  return false;
}

// Bump whenever classify's normalization or embedding input changes, to invalidate the persisted
// authz_classifications rows a previous version wrote. v2: camelCase/snake split + "whether" framing.
const CLASSIFIER_VERSION = 2;

/** Split camelCase / snake_case / kebab-case into lowercase space-separated words for embedding. */
export function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Short, identifier-shaped strings only (port of responseEvaluator.js's isValidString filter). */
function isValidString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 50
    && !value.includes(' ') && !/^\d+$/.test(value) && /^[a-zA-Z0-9_]+$/.test(value);
}

export interface AuthzAssessment {
  isAuthzRelevant: boolean;
  differences: PropDiff[];
  sensitiveKeys: string[];
  // the subset of sensitiveKeys hit by a key/path NAME (empty = the verdict rests on values only)
  nameKeys?: string[];
}

// A value that is a URL, path or filename is an ASSET reference, not an access-control state. A key
// whose NAME reads like an entitlement but whose VALUE is such an asset is content, not authorization:
// busuu's `course_pack_paywall_1000` is the cover image shown on the paywall screen (value an
// `https://…jpg`), and its name alone tripped the classifier ("paywall", 0.342) on all 96 course-pack
// false positives. Real access flags (`unlocked: true`, `tier: "premium"`) never look like this.
const ASSET_VALUE = /[/\\]|:\/\/|\.(?:jpe?g|png|gif|svg|webp|bmp|ico|mp[34]|wav|ogg|pdf|json|css|js|woff2?)(?:$|\?)/i;
function valueLooksLikeAsset(value: unknown): boolean {
  return typeof value === 'string' && (ASSET_VALUE.test(value) || value.length > 60);
}

/**
 * Port of responseEvaluator.js's assessAuthZ: diffed keys/paths/values classified, not the raw props.
 * The verdict is taken PER DIFF so a key's authz-relevance can be tied to the shape of its own value
 * (see valueLooksLikeAsset): a value that is itself an authz term (`tier: "free" -> "premium"`) always
 * counts, so string enums are preserved; a key that merely READS like an entitlement is honoured only
 * when its differing value is not a URL/asset.
 */
export async function assessAuthZ({ differences, classifier }: {
  differences: PropDiff[]; classifier: AuthzClassifier;
}): Promise<AuthzAssessment> {
  // Classify every candidate token once (cached): keys, path strings and values alike.
  const tokens = [...new Set(differences.flatMap((d) => [d.key, d.pathStr, d.current, d.reference]).filter(isValidString))];
  const relevant = new Map<string, boolean>();
  await Promise.all(tokens.map(async (t) => { relevant.set(t, (await classifier.classify(t)).isAuthZRelevant); }));
  const isRel = (v: unknown): v is string => typeof v === 'string' && relevant.get(v) === true;

  const nameKeys = new Set<string>();
  const sensitiveKeys = [...new Set(differences.flatMap((d) => {
    const hits: string[] = [];
    // A value that is itself an authz term always counts (string enums like `premium`/`locked`).
    if (isRel(d.current)) hits.push(d.current);
    if (isRel(d.reference)) hits.push(d.reference);
    // A key/path that reads like an entitlement counts only if the differing value is not an asset URL.
    const nameHit = [d.key, d.pathStr].find(isRel);
    if (nameHit !== undefined && !valueLooksLikeAsset(d.current) && !valueLooksLikeAsset(d.reference)) { hits.push(nameHit); nameKeys.add(nameHit); }
    return hits;
  }))];

  const hasAnyDifference = differences.some((d) => d.reference !== d.current);
  return { isAuthzRelevant: hasAnyDifference && sensitiveKeys.length > 0, differences, sensitiveKeys, nameKeys: [...nameKeys] };
}

// A term must be at least this likely to be about paid access (NLI relevance) to cast a direction vote.
// Verdicts on the stored findings were identical for any MIN_POLARITY_RELEVANCE in [0.4, 0.7].
const MIN_POLARITY_RELEVANCE = 0.5;

export interface DirectionAssessment {
  delta: number;            // > 0: candidate more restricted than the reference; < 0: less restricted
  evidence: string[];       // one `key:ref->cur(step)` per voting diff, for logs
  lessRestricted: boolean;  // positive evidence that the candidate is the MORE accessible side
}

const isFlag = (v: unknown): boolean => v === null || v === undefined || typeof v === 'boolean' || v === 0 || v === 1;
const isTerm = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_\- ]{0,40}$/.test(v);

/**
 * Which side of the swap is the restricted one. RAPIDOR's scope is a free user reaching a PAID sibling,
 * so the candidate must be the more restricted side; the relevance gate alone is symmetric and also
 * admits the inverse — a paid resource the user legitimately reached (a free preview) swapped for a
 * free sibling, which can never be a paid-content leak (getpronounce `shimmer -> daniel`).
 *
 * Only diffs the relevance gate already found authz-relevant vote (`sensitiveKeys`); MiniLM still decides
 * WHICH keys matter, the NLI polarity only HOW. A flag's key carries the sign and its value switches it
 * (`isFree: false -> true` = −1: less restricted); a string enum's values carry it (`tier: free -> premium`),
 * counted only when the key itself is about access. Drops only on positive evidence: a candidate no prop
 * votes on sums to 0 and is kept (lingualeo `available: null -> 0` casts no vote).
 */
export async function assessDirection({ authz, classifier }: {
  authz: Pick<AuthzAssessment, 'differences' | 'sensitiveKeys'>; classifier: AuthzClassifier;
}): Promise<DirectionAssessment> {
  const sensitive = new Set<unknown>(authz.sensitiveKeys);
  let delta = 0;
  const evidence: string[] = [];
  for (const d of authz.differences) {
    if (![d.key, d.pathStr, d.reference, d.current].some((t) => sensitive.has(t))) continue;
    let step = 0;
    if (isFlag(d.reference) && isFlag(d.current)) {
      const { polarity, relevance } = await classifier.polarity(String(d.key));
      if (relevance >= MIN_POLARITY_RELEVANCE) step = polarity * (Number(Boolean(d.current)) - Number(Boolean(d.reference)));
    } else if (isTerm(d.reference) && isTerm(d.current) && (await classifier.polarity(String(d.key))).relevance >= MIN_POLARITY_RELEVANCE) {
      const [ref, cur] = await Promise.all([classifier.polarity(d.reference), classifier.polarity(d.current)]);
      if (Math.max(ref.relevance, cur.relevance) >= MIN_POLARITY_RELEVANCE) step = cur.polarity - ref.polarity;
    }
    if (step !== 0) {
      delta += step;
      evidence.push(`${d.pathStr}:${String(d.reference)}->${String(d.current)}(${step.toFixed(2)})`);
    }
  }
  // The verdict is the SIGN of the summed vote: the candidate is the freer side iff the sum is negative,
  // i.e. iff some voting prop says so and nothing outvotes it. A candidate no prop votes on sums to 0 and
  // is kept, so the gate still only ever drops on positive evidence. There is no threshold to calibrate.
  // This was `delta < -0.20`, a cushion meant to absorb two props nearly cancelling. Audited over every
  // candidate of all 15 analyzed sites (scripts/debug/cushionAudit.ts): of the 1359 that reach this gate
  // the sum is > 0 for 1249, exactly 0 for 82 (no prop voted) and <= -0.20 for 28 — NOT ONE lands in
  // (-0.20, 0), the only band where the cushion changed a verdict, so it decided nothing while costing a
  // threshold nobody can label (a prop's true direction needs the rendered DOM). Re-run that audit before
  // touching MIN_POLARITY_RELEVANCE or the polarity prompts.
  return { delta, evidence, lessRestricted: delta < 0 };
}
