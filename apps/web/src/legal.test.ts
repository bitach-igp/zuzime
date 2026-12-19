import { describe, expect, it } from 'vitest';
import { fixtureItems } from './build-fixture.ts';
import { DOC_KEYS, fetchLegalDocuments, israelDate, LegalBuildError, OPTIONAL_DOC_KEYS, parseLegalDocuments, publishedDocKeys, REQUIRED_DOC_KEYS } from './legal.ts';

const answer = (items: unknown[], status = 200) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => ({ items }) });

describe('legal documents at build time (T-0048)', () => {
  it('reads every published kind, both languages', async () => {
    const docs = await fetchLegalDocuments('https://api.example.test/v1', answer(fixtureItems()));
    expect(Object.keys(docs)).toEqual([...DOC_KEYS]);
    expect(docs.terms.title.he).toBe('terms כותרת');
    expect(docs.terms.effectiveDate).toBe('2026-03-04');
  });

  it('asks for GET {base}/legal/documents, without a trailing-slash accident, and never follows a redirect', async () => {
    let seen: { url: string; redirect: string | undefined } | undefined;
    await fetchLegalDocuments('https://api.example.test/v1/', async (url, init) => {
      seen = { url, redirect: init?.redirect };
      return { ok: true, status: 200, json: async () => ({ items: fixtureItems() }) };
    });
    expect(seen).toEqual({ url: 'https://api.example.test/v1/legal/documents', redirect: 'error' });
  });

  it('requires only terms and privacy; the other five kinds are optional (T-1697)', () => {
    expect([...REQUIRED_DOC_KEYS]).toEqual(['terms', 'privacy']);
    expect([...OPTIONAL_DOC_KEYS]).toEqual(['cardholder', 'esim', 'insurance', 'p2p', 'funder']);
    expect([...REQUIRED_DOC_KEYS, ...OPTIONAL_DOC_KEYS].sort()).toEqual([...DOC_KEYS].sort());
  });

  it.each(REQUIRED_DOC_KEYS)('fails the build when %s has no published version', async (kind) => {
    await expect(fetchLegalDocuments('https://x.test/v1', answer(fixtureItems({ omit: [kind] })))).rejects.toThrow(new LegalBuildError(`no published version for: ${kind}`));
  });

  it.each(OPTIONAL_DOC_KEYS)('builds without %s: the kind is simply absent, and the others are kept', async (kind) => {
    const docs = await fetchLegalDocuments('https://x.test/v1', answer(fixtureItems({ omit: [kind] })));
    expect(kind in docs).toBe(false);
    expect(publishedDocKeys(docs)).toEqual(DOC_KEYS.filter((k) => k !== kind));
    expect(docs.terms.title.en).toBe('terms title');
  });

  it('builds from terms and privacy alone', () => {
    const docs = parseLegalDocuments({ items: fixtureItems({ omit: OPTIONAL_DOC_KEYS }) });
    expect(Object.keys(docs)).toEqual(['terms', 'privacy']);
    expect(publishedDocKeys(docs)).toEqual(['terms', 'privacy']);
  });

  it('a kind that is listed but malformed or doubled still fails the build, optional or not', () => {
    const bad = (key: string, patch: Record<string, unknown>) => fixtureItems().map((d) => ((d as { docKey: string }).docKey === key ? { ...(d as object), ...patch } : d));
    expect(() => parseLegalDocuments({ items: bad('esim', { body: { en: 'x', he: '' } }) })).toThrow(/esim body must carry non-empty text in both languages/);
    expect(() => parseLegalDocuments({ items: bad('funder', { version: 0 }) })).toThrow(/funder has no valid version/);
    expect(() => parseLegalDocuments({ items: [...fixtureItems(), fixtureItems()[3]] })).toThrow(/twice/);
  });

  it('names every missing required kind at once, and no optional one', () => {
    expect(() => parseLegalDocuments({ items: fixtureItems({ omit: ['terms', 'privacy', 'esim'] }) })).toThrow(new LegalBuildError('no published version for: terms, privacy'));
  });

  it('fails closed on an error status, an unreachable API, a non-JSON answer and a malformed document', async () => {
    await expect(fetchLegalDocuments('https://x.test/v1', answer([], 503))).rejects.toThrow(/answered 503/);
    await expect(fetchLegalDocuments('https://x.test/v1', async () => { throw new Error('ECONNREFUSED'); })).rejects.toThrow(/could not be reached/);
    await expect(fetchLegalDocuments('https://x.test/v1', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } }))).rejects.toThrow(/not JSON/);
    const bad = (patch: Record<string, unknown>) => fixtureItems().map((d, i) => (i === 0 ? { ...(d as object), ...patch } : d));
    expect(() => parseLegalDocuments({ items: bad({ body: { en: 'only english', he: '' } }) })).toThrow(/both languages/);
    expect(() => parseLegalDocuments({ items: bad({ version: 0 }) })).toThrow(/valid version/);
    expect(() => parseLegalDocuments({ items: bad({ effectiveAt: 'soon' }) })).toThrow(/effectiveAt/);
    expect(() => parseLegalDocuments({ items: [...fixtureItems(), fixtureItems()[0]] })).toThrow(/twice/);
    expect(() => parseLegalDocuments({})).toThrow(/no items/);
  });

  it('does not put the response into the error (it may carry anything)', async () => {
    const res = async () => ({ ok: false, status: 500, json: async () => ({ detail: 'SECRET-DETAIL' }) });
    await expect(fetchLegalDocuments('https://x.test/v1', res)).rejects.not.toThrow(/SECRET-DETAIL/);
  });

  it('ignores a kind this site does not know, rather than publishing it unreviewed', () => {
    const docs = parseLegalDocuments({ items: [...fixtureItems(), { docKey: 'future', version: 1 }] });
    expect(Object.keys(docs)).toEqual([...DOC_KEYS]);
  });

  it('dates a version by the Israel calendar day, not UTC', () => {
    expect(israelDate(new Date('2026-11-30T22:00:00Z'))).toBe('2026-12-01');
    expect(israelDate(new Date('2026-07-01T20:59:00Z'))).toBe('2026-07-01');
    expect(israelDate(new Date('2026-07-01T21:00:00Z'))).toBe('2026-07-02');
    const items = fixtureItems().map((d, i) => (i === 0 ? { ...(d as object), effectiveAt: '2026-11-30T22:00:00.000Z' } : d));
    expect(parseLegalDocuments({ items }).terms.effectiveDate).toBe('2026-12-01');
  });
});
