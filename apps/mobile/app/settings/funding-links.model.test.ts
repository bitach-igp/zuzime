// T-1374 TST-WAL-015: the funding-links model over a fake FundingLinkApi: both sections load, a link ends only after the 204,
// FEATURE_OFF reads `off`, and the invite button pushes /funder/link-invite.
import { describe, expect, it } from 'vitest';
import type { FundingLinkApi } from '../../src/api.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createFundingLinksModel } from './funding-links.model.ts';

const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
const A = '0190aaaa-0000-7000-8000-00000000000a';
const B = '0190aaaa-0000-7000-8000-00000000000b';
const C = '0190aaaa-0000-7000-8000-00000000000c';
const LINKS = { funders: [{ linkId: A, name: 'Avi Levi', since: '2026-11-01T10:00:00Z' }], funded: [{ linkId: B, since: '2026-11-05T10:00:00Z' }, { linkId: C, name: 'Dana', since: '2026-11-06T10:00:00Z' }] };

function setup(opts: { links?: unknown; end?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  const api: Pick<FundingLinkApi, 'links' | 'end'> = {
    links: async () => {
      calls.push('links');
      if (opts.links) throw opts.links;
      return LINKS;
    },
    end: async (id) => {
      calls.push(`end:${id}`);
      await opts.end?.();
    },
  };
  const router = memoryRouter('/settings/funding-links');
  return { model: createFundingLinksModel({ fundingLinks: api, router }), calls, router };
}

describe('funding links model', () => {
  it('loads both sections, in the API order, with an absent name left absent', async () => {
    const { model } = setup();
    expect(model.store.get().mode).toBe('loading');
    await model.load();
    const s = model.store.get();
    expect(s.mode).toBe('ready');
    expect(s.funders).toEqual([{ linkId: A, name: 'Avi Levi', since: '2026-11-01T10:00:00Z' }]);
    expect(s.funded.map((r) => r.linkId)).toEqual([B, C]);
    expect(s.funded[0]).not.toHaveProperty('name');
  });

  it('asks first: no end call until confirmed, and cancel drops the step', async () => {
    const { model, calls } = setup();
    await model.load();
    model.askEnd(B);
    expect(model.store.get().confirming).toBe(B);
    model.cancelEnd();
    await model.confirmEnd();
    expect(calls).toEqual(['links']);
    expect(model.store.get().funded).toHaveLength(2);
    model.askEnd('unknown');
    expect(model.store.get().confirming).toBeUndefined();
  });

  it('removes the row only after the end succeeds', async () => {
    let release!: () => void;
    const { model, calls } = setup({ end: () => new Promise<void>((r) => (release = r)) });
    await model.load();
    model.askEnd(B);
    const p = model.confirmEnd();
    expect(model.store.get().funded.map((r) => r.linkId)).toEqual([B, C]);
    expect(model.store.get().busy).toBe(B);
    release();
    await p;
    expect(calls).toEqual(['links', `end:${B}`]);
    expect(model.store.get().funded.map((r) => r.linkId)).toEqual([C]);
    expect(model.store.get().funders).toHaveLength(1);
    expect(model.store.get().confirming).toBeUndefined();
  });

  it('keeps the row and says so when the end fails', async () => {
    const { model } = setup({ end: () => Promise.reject(new TypeError('offline')) });
    await model.load();
    model.askEnd(A);
    await model.confirmEnd();
    const s = model.store.get();
    expect(s.funders.map((r) => r.linkId)).toEqual([A]);
    expect(s.error).toBe('common.error.generic');
    expect(s.busy).toBeUndefined();
    expect(s.mode).toBe('ready');
  });

  it('says unavailable on a 503', async () => {
    const { model } = setup({ end: () => Promise.reject(problem('PROVIDER_UNAVAILABLE', 503)) });
    await model.load();
    model.askEnd(A);
    await model.confirmEnd();
    expect(model.store.get().error).toBe('common.error.unavailable');
  });

  it('reads off on FEATURE_OFF, from the list and from an end', async () => {
    const a = setup({ links: problem('FEATURE_OFF', 404) });
    await a.model.load();
    expect(a.model.store.get().mode).toBe('off');
    const b = setup({ end: () => Promise.reject(problem('FEATURE_OFF', 404)) });
    await b.model.load();
    b.model.askEnd(A);
    await b.model.confirmEnd();
    expect(b.model.store.get().mode).toBe('off');
    expect(b.model.store.get().funders).toEqual([]);
  });

  it('shows an error with a retry when the list cannot load', async () => {
    const { model } = setup({ links: new TypeError('offline') });
    await model.load();
    expect(model.store.get().mode).toBe('error');
    expect(model.store.get().error).toBe('common.error.generic');
  });

  it('pushes /funder/link-invite from the invite button', async () => {
    const { model, router } = setup();
    await model.load();
    model.invite();
    expect(router.current()).toBe('/funder/link-invite');
  });
});
