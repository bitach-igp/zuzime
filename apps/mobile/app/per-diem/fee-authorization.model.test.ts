// T-1528 (ADR-019 decision 5, owner decision F8) M1 to M7: the monthly fee authorization model over a fake FeeAuthorizationApi.
// Nothing starts agreed, the version and hash SHOWN are what is sent, a failed grant records nothing and retries with the same key.
import { describe, expect, it } from 'vitest';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { FeeAuthorization, FeeAuthorizationApi, FeeAuthorizationState, FeeAuthorizationWithdrawOnly } from '../../src/api.ts';
import { createFeeAuthorizationModel } from './fee-authorization.model.ts';

const refusal = (code: ApiProblem['code'], status: number, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra });
const HASH = 'a'.repeat(63) + '1';
const agreement = (over: Partial<FeeAuthorizationState['agreement']> = {}): FeeAuthorizationState['agreement'] => ({
  version: 3,
  title: { en: 'Monthly fee', he: 'דמי חודש' },
  body: { en: 'I authorize Zuz <b>to deduct</b> the fee.', he: 'אני מאשר/ת לזוז לגבות את הדמים.' },
  fee: { minor: '500', currency: 'USD' },
  hash: HASH,
  placeholder: false,
  effectiveAt: '2026-12-01T00:00:00Z',
  ...over,
});
const live = (version = 3): FeeAuthorization => ({ id: '0190aaaa-0000-7000-8000-0000000000a1', agreementVersion: version, fee: { minor: '500', currency: 'USD' }, grantedAt: '2026-12-10T08:00:00Z' });

type Read = FeeAuthorizationState | FeeAuthorizationWithdrawOnly;
function setup(opts: { state?: () => Read; grant?: (n: number) => Promise<FeeAuthorization>; revoke?: () => Promise<FeeAuthorization>; get?: () => Promise<Read>; isProd?: boolean } = {}) {
  const calls: string[] = [];
  const revokeKeys: string[] = [];
  const grants: { id: string; body: { agreementVersion: number; agreementHash: string; locale: string }; key: string }[] = [];
  let state: Read = { enabled: true as const, agreement: agreement(), live: null };
  let n = 0;
  const api: FeeAuthorizationApi = {
    async get() {
      calls.push('get');
      return opts.get ? opts.get() : opts.state ? opts.state() : state;
    },
    async grant(id, body, key) {
      calls.push('grant');
      grants.push({ id, body, key });
      const r = await (opts.grant ? opts.grant(++n) : Promise.resolve(live()));
      state = { ...state, live: r } as Read;
      return r;
    },
    async revoke(_id, key) {
      calls.push('revoke');
      revokeKeys.push(key);
      const r = await (opts.revoke ? opts.revoke() : Promise.resolve({ ...live(), revokedAt: '2026-12-11T08:00:00Z' }));
      state = { ...state, live: null } as Read;
      return r;
    },
  };
  let k = 0;
  const model = createFeeAuthorizationModel({ feeAuthorization: api, enrolmentId: 'e1', locale: 'en', newKey: () => `key-${String(++k).padStart(8, '0')}`, ...(opts.isProd ? { isProd: true } : {}) });
  return { model, calls, grants, revokeKeys, setState: (s: Read) => (state = s) };
}

describe('T-1528 fee authorization model', () => {
  it('M1 FEATURE_OFF: mode off, no grant or revoke is possible', async () => {
    const { model, calls } = setup({ get: () => Promise.reject(refusal('FEATURE_OFF', 404)) });
    await model.load();
    expect(model.store.get().mode).toBe('off');
    model.setAgreed(true);
    await model.authorize();
    model.revoke();
    await model.confirmRevoke();
    expect(calls).toEqual(['get']);
    expect(model.store.get().agreed).toBe(false);
  });

  it('M2 no live authorization: refused until the toggle is on; then one grant with the shown version, hash and locale', async () => {
    const { model, calls, grants } = setup();
    await model.load();
    const s = model.store.get();
    expect(s.mode).toBe('ready');
    expect(s.agreed).toBe(false);
    expect(s.live).toBeUndefined();
    expect(s.agreement?.body.en).toBe('I authorize Zuz <b>to deduct</b> the fee.');
    await model.authorize();
    expect(calls).toEqual(['get']);
    model.setAgreed(true);
    await model.authorize();
    expect(grants).toEqual([{ id: 'e1', body: { agreementVersion: 3, agreementHash: HASH, locale: 'en' }, key: 'key-00000001' }]);
    expect(grants[0]?.body.agreementHash).toMatch(/^[0-9a-f]{64}$/);
    // A success re-reads the state from the server.
    expect(calls).toEqual(['get', 'grant', 'get']);
  });

  it('M3 two taps while a grant is in flight make one call', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { model, grants } = setup({ grant: async () => (await gate, live()) });
    await model.load();
    model.setAgreed(true);
    const a = model.authorize();
    const b = model.authorize();
    release();
    await Promise.all([a, b]);
    expect(grants).toHaveLength(1);
  });

  it('M4 a failed grant (503) changes nothing, keeps the toggle on, and the retry sends the same key', async () => {
    const { model, grants } = setup({ grant: (n) => (n === 1 ? Promise.reject(refusal('PROVIDER_UNAVAILABLE', 503)) : Promise.resolve(live())) });
    await model.load();
    model.setAgreed(true);
    await model.authorize();
    let s = model.store.get();
    expect(s.live).toBeUndefined();
    expect(s.agreed).toBe(true);
    expect(s.busy).toBe(false);
    expect(s.error).toBe('feeAuth.unconfirmed');
    await model.authorize();
    expect(grants).toHaveLength(2);
    expect(grants[1]?.key).toBe(grants[0]?.key);
    s = model.store.get();
    expect(s.live?.agreementVersion).toBe(3);
    expect(s.error).toBeUndefined();
  });

  it('M5 VALIDATION_FAILED naming a newer version: re-reads, toggle off, changed notice set, and the next grant takes a new key', async () => {
    let newer = false;
    const { model, grants, calls } = setup({
      state: () => ({ enabled: true as const, agreement: newer ? agreement({ version: 4, hash: 'b'.repeat(64) }) : agreement(), live: null }),
      grant: () => ((newer = true), Promise.reject(refusal('VALIDATION_FAILED', 422, { agreementVersion: 4 }))),
    });
    await model.load();
    model.setAgreed(true);
    await model.authorize();
    const s = model.store.get();
    expect(calls).toEqual(['get', 'grant', 'get']);
    expect(s.agreed).toBe(false);
    expect(s.changed).toBe(true);
    expect(s.agreement?.version).toBe(4);
    model.setAgreed(true);
    await model.authorize();
    expect(grants[1]?.body).toMatchObject({ agreementVersion: 4, agreementHash: 'b'.repeat(64) });
    expect(grants[1]?.key).not.toBe(grants[0]?.key);
  });

  it('M6 live: revoke asks a confirm; cancel calls nothing; confirm calls revoke once and re-reads to not authorized', async () => {
    const { model, calls } = setup({ state: () => ({ enabled: true as const, agreement: agreement(), live: live() }) });
    await model.load();
    expect(model.store.get().live?.grantedAt).toBe('2026-12-10T08:00:00Z');
    model.revoke();
    expect(model.store.get().confirmingRevoke).toBe(true);
    expect(calls).toEqual(['get']);
    model.cancelRevoke();
    await model.confirmRevoke();
    expect(calls).toEqual(['get']);
    model.revoke();
    const a = model.confirmRevoke();
    const b = model.confirmRevoke();
    await Promise.all([a, b]);
    expect(calls).toEqual(['get', 'revoke', 'get']);
  });

  it('M6b revoke works after a re-read shows it gone; a failed revoke keeps the authorization shown', async () => {
    const { model } = setup({ state: () => ({ enabled: true as const, agreement: agreement(), live: live() }), revoke: () => Promise.reject(refusal('PROVIDER_UNAVAILABLE', 503)) });
    await model.load();
    model.revoke();
    await model.confirmRevoke();
    const s = model.store.get();
    expect(s.live).toBeDefined();
    expect(s.error).toBe('feeAuth.unconfirmed');
  });

  it('R1 the grant lands but the reply is lost: neutral message, a quiet re-read shows it live, and the spent key is not reused', async () => {
    let landed = false;
    const { model, grants, calls } = setup({
      state: () => ({ enabled: true as const, agreement: agreement(), live: landed ? live() : null }),
      grant: () => ((landed = true), Promise.reject(new TypeError('network lost'))),
    });
    await model.load();
    model.setAgreed(true);
    await model.authorize();
    const s = model.store.get();
    expect(calls).toEqual(['get', 'grant', 'get']);
    expect(s.live?.agreementVersion).toBe(3);
    expect(s.error).toBeUndefined();
    expect(s.canAuthorize).toBe(false);
    expect(grants).toHaveLength(1);
  });

  it('R1b the reply is lost and nothing landed: neutral message (never "nothing was changed"), the retry reuses the same key', async () => {
    const { model, grants } = setup({ grant: (n) => (n === 1 ? Promise.reject(new TypeError('timeout')) : Promise.resolve(live())) });
    await model.load();
    model.setAgreed(true);
    await model.authorize();
    expect(model.store.get().error).toBe('feeAuth.unconfirmed');
    expect(model.store.get().live).toBeUndefined();
    await model.authorize();
    expect(grants.map((g) => g.key)).toEqual(['key-00000001', 'key-00000001']);
  });

  it('R1c a 4xx refusal says nothing was changed; a cancelled passkey sent nothing', async () => {
    const a = setup({ grant: () => Promise.reject(refusal('IDEMPOTENCY_CONFLICT', 409)) });
    await a.model.load();
    a.model.setAgreed(true);
    await a.model.authorize();
    expect(a.model.store.get().error).toBe('feeAuth.error');
    const b = setup({ grant: () => Promise.reject(Object.assign(new Error('x'), { code: 'PASSKEY_CANCELLED' })) });
    await b.model.load();
    b.model.setAgreed(true);
    await b.model.authorize();
    expect(b.model.store.get().error).toBe('feeAuth.error');
  });

  it('R1d a revoke whose reply is lost: neutral message, re-read shows it gone, nothing left to withdraw', async () => {
    let gone = false;
    const { model, calls } = setup({
      state: () => ({ enabled: true as const, agreement: agreement(), live: gone ? null : live() }),
      revoke: () => ((gone = true), Promise.reject(new TypeError('network lost'))),
    });
    await model.load();
    model.revoke();
    await model.confirmRevoke();
    expect(calls).toEqual(['get', 'revoke', 'get']);
    expect(model.store.get().live).toBeUndefined();
    expect(model.store.get().error).toBeUndefined();
  });

  it('M7 fee 0n is a no-fee line; a placeholder shows the draft notice, and in prod hides authorize', async () => {
    const zero = setup({ state: () => ({ enabled: true as const, agreement: agreement({ fee: { minor: '0', currency: 'USD' }, placeholder: true }), live: null }) });
    await zero.model.load();
    expect(zero.model.store.get().agreement?.fee).toEqual({ minor: 0n, currency: 'USD' });
    expect(zero.model.store.get().placeholder).toBe(true);
    expect(zero.model.store.get().canAuthorize).toBe(true);
    const prod = setup({ isProd: true, state: () => ({ enabled: true as const, agreement: agreement({ placeholder: true }), live: null }) });
    await prod.model.load();
    expect(prod.model.store.get().canAuthorize).toBe(false);
    prod.model.setAgreed(true);
    await prod.model.authorize();
    expect(prod.calls).toEqual(['get']);
  });

  it('NOT_FOUND is missing; another failure is an error with a retry; the other language is one tap away', async () => {
    const m = setup({ get: () => Promise.reject(refusal('NOT_FOUND', 404)) });
    await m.model.load();
    expect(m.model.store.get().mode).toBe('missing');
    const e = setup({ get: () => Promise.reject(new TypeError('offline')) });
    await e.model.load();
    expect(e.model.store.get().mode).toBe('error');
    const ok = setup();
    await ok.model.load();
    ok.model.showLanguage('he');
    expect(ok.model.store.get().shown).toBe('he');
    ok.model.setAgreed(true);
    await ok.model.authorize();
    expect(ok.grants[0]?.body.locale).toBe('he');
  });

  // T-1538: with billing.monthlyFee off a live authorization is still shown, and can only be withdrawn.
  const summary = (): FeeAuthorizationWithdrawOnly['agreement'] => ({ version: 3, title: { en: 'Monthly fee', he: 'דמי חודש' }, fee: { minor: '500', currency: 'USD' } });
  const wo = (): FeeAuthorizationWithdrawOnly => ({ enabled: false as const, agreement: summary(), live: live() });

  it('WM4 enabled:false: mode withdrawOnly with the summary and the live authorization; authorize makes no call even with the toggle forced on', async () => {
    const { model, calls, grants } = setup({ state: wo });
    await model.load();
    const s = model.store.get();
    expect(s.mode).toBe('withdrawOnly');
    expect(s.summary).toMatchObject({ version: 3, title: { en: 'Monthly fee', he: 'דמי חודש' }, fee: { minor: 500n, currency: 'USD' } });
    expect(s.live?.grantedAt).toBe('2026-12-10T08:00:00Z');
    expect(s.canAuthorize).toBe(false);
    model.setAgreed(true);
    model.store.patch({ agreed: true });
    await model.authorize();
    expect(grants).toEqual([]);
    expect(calls).toEqual(['get']);
  });

  it('WM5 withdrawOnly: revoke asks a confirm; cancel calls nothing; confirm calls revoke once (no step-up) and the FEATURE_OFF re-read lands in withdrawn', async () => {
    let gone = false;
    const { model, calls } = setup({
      get: () => (gone ? Promise.reject(refusal('FEATURE_OFF', 404)) : Promise.resolve(wo())),
      revoke: () => ((gone = true), Promise.resolve({ ...live(), revokedAt: '2026-12-11T08:00:00Z' })),
    });
    await model.load();
    model.revoke();
    expect(model.store.get().confirmingRevoke).toBe(true);
    model.cancelRevoke();
    await model.confirmRevoke();
    expect(calls).toEqual(['get']);
    model.revoke();
    const a = model.confirmRevoke();
    const b = model.confirmRevoke();
    await Promise.all([a, b]);
    expect(calls).toEqual(['get', 'revoke', 'get']);
    const s = model.store.get();
    expect(s.mode).toBe('withdrawn');
    expect(s.live).toBeUndefined();
    expect(s.canAuthorize).toBe(false);
  });

  it('WM5b withdrawOnly keeps T-1528 rules: a lost reply says "could not confirm", re-reads quietly, and a retry reuses the key', async () => {
    let n = 0;
    const { model, calls, revokeKeys } = setup({ state: wo, revoke: () => (++n === 1 ? Promise.reject(new TypeError('lost')) : Promise.resolve({ ...live(), revokedAt: '2026-12-11T08:00:00Z' })) });
    await model.load();
    model.revoke();
    await model.confirmRevoke();
    expect(calls).toEqual(['get', 'revoke', 'get']);
    expect(model.store.get().mode).toBe('withdrawOnly');
    expect(model.store.get().live).toBeDefined();
    expect(model.store.get().error).toBe('feeAuth.unconfirmed');
    model.revoke();
    await model.confirmRevoke();
    expect(calls.filter((c) => c === 'revoke')).toHaveLength(2);
    expect(revokeKeys[1]).toBe(revokeKeys[0]);
  });
});
