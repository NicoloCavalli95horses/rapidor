import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { maskJsonBodyPreservingSignals, redactHeaderValues, scrubIdentity, SECRET_HEADER_KEYS } from '../src/db/sanitize';
import {
  getServerResponseSimilarity, isIdenticalResponse, isEmptyJsonResponse, isErrorEnvelopeResponse, canonicalResponseKey,
} from '../src/analysis/responseEvaluate';
import type { ResponseLike } from '../src/analysis/requestForge';

const SALT = 'test-salt-1234';
const mask = (body: string) => maskJsonBodyPreservingSignals({ body, salt: SALT });
const resp = (body: string, status = 200, contentType = 'application/json'): ResponseLike =>
  ({ status, contentType, headers: { 'content-type': contentType }, body });

describe('maskJsonBodyPreservingSignals — the detector reads the SAME signals from a masked body', () => {
  const bodies = [
    JSON.stringify({ id: 42, title: 'Secret paid lesson', free: false, items: [{ id: 1, name: 'x' }, { id: 2, name: 'y' }], total: 2 }),
    JSON.stringify({ data: { data: [], total: 0 } }),             // empty-data
    JSON.stringify({ error: true, errorCode: 'NOPE', requestId: 'abc' }), // error envelope (truthy error)
    JSON.stringify({ status: 'error', message: 'denied' }),       // error envelope (status string)
    JSON.stringify({ ok: true, lessons: [{ slug: 'hiragana-1', locked: true }] }),
    '<html><body>Paid content here</body></html>',                // non-JSON
    '[]',
    '{}',
  ];

  for (const body of bodies) {
    it(`preserves guard verdicts for: ${body.slice(0, 40)}`, () => {
      const masked = mask(body);
      // empty-data / error-envelope verdicts identical
      assert.equal(isEmptyJsonResponse({ body: masked }), isEmptyJsonResponse({ body }), 'empty-data verdict');
      assert.equal(isErrorEnvelopeResponse({ body: masked }), isErrorEnvelopeResponse({ body }), 'error-envelope verdict');
      // JSON shape (top-level key count) identical, so getServerResponseSimilarity's shape arm matches
      const sim = getServerResponseSimilarity(resp(body), resp(masked));
      assert.equal(sim.bodyShape.refKeys, sim.bodyShape.candKeys, 'top-level key count');
      // body length within the length guard's tolerance (same order of magnitude; strings keep their length)
      assert.ok(sim.bodyLength.isSimilar, 'length not truncated');
    });
  }

  it('preserves equality: two originally-equal bodies stay equal, two different stay different', () => {
    const a = JSON.stringify({ a: 'hello', n: 1 });
    const aSameDeep = JSON.stringify({ n: 1, a: 'hello' });   // deep-equal, different key order
    const b = JSON.stringify({ a: 'world', n: 1 });           // differs by one string value
    assert.ok(isIdenticalResponse({ reference: resp(a), candidate: resp(aSameDeep) }), 'deep-equal before');
    assert.ok(isIdenticalResponse({ reference: resp(mask(a)), candidate: resp(mask(aSameDeep)) }), 'deep-equal after');
    assert.ok(!isIdenticalResponse({ reference: resp(a), candidate: resp(b) }), 'differ before');
    assert.ok(!isIdenticalResponse({ reference: resp(mask(a)), candidate: resp(mask(b)) }), 'differ after');
    // canonical keys: equal stays equal, different stays different (cross-table dedup / history)
    assert.equal(
      canonicalResponseKey({ status: 200, body: mask(a) }),
      canonicalResponseKey({ status: 200, body: mask(aSameDeep) }), 'canonical equal',
    );
    assert.notEqual(
      canonicalResponseKey({ status: 200, body: mask(a) }),
      canonicalResponseKey({ status: 200, body: mask(b) }), 'canonical different',
    );
  });

  it('makes readable string content unreadable but keeps numbers/booleans/keys', () => {
    const masked = mask(JSON.stringify({ title: 'The Paid Lesson', price: 999, free: false }));
    const obj = JSON.parse(masked);
    assert.ok(Object.hasOwn(obj, 'title') && Object.hasOwn(obj, 'price') && Object.hasOwn(obj, 'free'), 'keys kept');
    assert.notEqual(obj.title, 'The Paid Lesson', 'string content gone');
    assert.equal(typeof obj.title, 'string');
    assert.equal(obj.price, 999, 'number kept');
    assert.equal(obj.free, false, 'boolean kept');
  });

  it('is deterministic (same salt -> same output)', () => {
    const b = JSON.stringify({ x: 'abc' });
    assert.equal(mask(b), mask(b));
  });
});

describe('redactHeaderValues', () => {
  it('redacts secret header values, keeps the keys and other headers', () => {
    const json = JSON.stringify({ authorization: 'Bearer eyJsecret', 'set-cookie': 'sid=123', accept: '*/*', 'user-agent': 'UA' });
    const out = JSON.parse(redactHeaderValues({ json, keys: SECRET_HEADER_KEYS }));
    assert.equal(out.authorization, '<redacted>');
    assert.equal(out['set-cookie'], '<redacted>');
    assert.equal(out.accept, '*/*');
    assert.equal(out['user-agent'], 'UA');
  });

  it('covers bearer-equivalent credentials that travel under vendor-specific keys', () => {
    // One of these alone replays the operator's authenticated session, so the list cannot stop at
    // `authorization`; the device/visitor ids go with them (no research value, cross-site identifier).
    const json = JSON.stringify({
      'x-apitoken': 'PxS5Qsu1rBX_j5pHvg6-OA:14f74ff9', anonymousid: 'MTc0MmEzNmIt',
      'x-browser-id': 'a4d1273b-723c', accept: '*/*',
    });
    const out = JSON.parse(redactHeaderValues({ json, keys: SECRET_HEADER_KEYS }));
    assert.equal(out['x-apitoken'], '<redacted>');
    assert.equal(out.anonymousid, '<redacted>');
    assert.equal(out['x-browser-id'], '<redacted>');
    assert.equal(out.accept, '*/*');
  });
});

describe('scrubIdentity', () => {
  it('replaces emails, name tokens and JWTs', () => {
    const out = scrubIdentity({
      text: 'from me@example.com (Jane Doe) token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig',
      replacements: [['me@example.com', 'researcher@example.org'], ['Jane Doe', 'researcher']],
    });
    assert.ok(!out.includes('me@example.com'));
    assert.ok(!out.includes('Jane Doe'));
    assert.ok(!out.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
    assert.ok(out.includes('<redacted-jwt>'));
  });

  it('scrubs the full name but leaves a common word that coincides with the surname', () => {
    // A surname can also be a common noun in lesson content; only the full/anchored name must go.
    const out = scrubIdentity({
      text: 'The baker greeted Jane Baker warmly.',
      replacements: [['Jane Baker', 'researcher']],
    });
    assert.ok(out.includes('The baker greeted'), 'common word kept');
    assert.ok(!out.includes('Jane Baker'), 'full name scrubbed');
  });

  it('redacts credentials recognised by shape, with no identity list', () => {
    // A payment client secret reaches the React store during a real checkout, so no list can predict it.
    const stripe = ['cs', 'live', 'b0MdGcjveZZ62VM1G3rBXg8HBURUaxAdAr5ZREFO'].join('_');
    const out = scrubIdentity({ text: `{"clientSecret":"${stripe}","n":1}`, replacements: [] });
    assert.ok(!out.includes('cs_live'), 'payment client secret gone');
    assert.ok(out.includes('<redacted-secret>'), 'replaced by a marker');
    assert.ok(out.includes('"clientSecret":') && out.includes('"n":1'), 'keys and non-secret values kept');
  });
});

describe('scrubIdentity — a bare surname only where the context proves it is identity', () => {
  // Mirrors the rule shapes scripts/sanitizeDb.ts passes for the operator's own surname (that script is
  // gitignored, so the literals live there): a surname that is also a common noun must survive in page
  // content and disappear from name fields, name query params and whole JSON string values.
  const surnameRules: Array<[RegExp, string]> = [
    [/((?:last|family|sur|full|display|user|nick)[\s._%+-]*name"?\s*[=:]\s*"?)bak(?:er)?[a-z0-9]*/gi, '$1researcher'],
    [/"bak(?:er)?"(?!\s*:)/gi, '"researcher"'],
  ];
  const scrub = (text: string) => scrubIdentity({ text, replacements: [], regexReplacements: surnameRules });

  it('scrubs the surname in a JSON name field, a query param and a standalone string value', () => {
    assert.equal(scrub('{"firstName":"researcher","lastName":"Baker"}'), '{"firstName":"researcher","lastName":"researcher"}');
    assert.ok(!scrub('&ep.user_data.address.0.last_name=baker&_et=35').includes('baker'), 'analytics beacon param');
    assert.equal(scrub('{"placeholder":"Nom de famille","value":"Baker"}'), '{"placeholder":"Nom de famille","value":"researcher"}');
  });

  it('leaves the same word alone in lesson content and as a JSON key', () => {
    assert.equal(scrub('The baker greeted us; Baker Street was quiet.'), 'The baker greeted us; Baker Street was quiet.');
    assert.equal(scrub('{"baker":{"id":3}}'), '{"baker":{"id":3}}', 'a key is not a value');
  });
});
