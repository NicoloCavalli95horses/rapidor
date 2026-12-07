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
});
