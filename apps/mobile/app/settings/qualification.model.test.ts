// T-1756: "Your qualification". The model reads the member's standing, asks for a review once, and shows only what the server answers.
import { describe, expect, it } from 'vitest';
import { ApiError } from '@zuz/sdk';
import type { MyQualification, QualificationApi } from '../../src/api.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createQualificationModel, reasonKey } from './qualification.model.ts';

const q = (status: MyQualification['status'], reasonCategory: MyQualification['reasonCategory'] = null): MyQualification => ({ status, reasonCategory, updatedAt: status ? '2026-12-20T10:00:00Z' : null });
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as never);

function make(start: MyQualification, request: () => Promise<MyQualification> = async () => q('pending'), mine?: () => Promise<MyQualification>) {
  const calls: string[] = [];
  const api: QualificationApi = {
    mine: mine ?? (async () => (calls.push('mine'), start)),
    request: () => (calls.push('request'), request()),
  };
  const router = memoryRouter('/settings/qualification');
  return { model: createQualificationModel({ qualification: api, router }), calls, router };
}

describe('my qualification (T-1756)', () => {
  for (const status of [null, 'pending', 'verified', 'rejected', 'needs_more'] as const) {
    it(`shows the status the server answers: ${status}`, async () => {
      const m = make(q(status));
      await m.model.load();
      expect(m.model.store.get()).toMatchObject({ phase: 'ready', standing: q(status) });
    });
  }

  it('has a sentence for every reason, and reads an unknown one as other', () => {
    for (const reason of ['evidence_missing', 'evidence_unclear', 'evidence_expired', 'details_mismatch', 'not_eligible', 'other'] as const) {
      expect(reasonKey(reason)).toBe(`qualification.reason.${reason}`);
    }
    expect(reasonKey('something_new')).toBe('qualification.reason.other');
    expect(reasonKey(null)).toBe('qualification.reason.other');
  });

  for (const from of [null, 'needs_more'] as const) {
    it(`asking from ${from} moves to the status the server answers`, async () => {
      const m = make(q(from));
      await m.model.load();
      await m.model.ask();
      expect(m.calls).toEqual(['mine', 'request']);
      expect(m.model.store.get()).toMatchObject({ busy: false, failed: false, standing: q('pending') });
    });
  }

  for (const from of ['pending', 'verified', 'rejected'] as const) {
    it(`sends nothing from ${from}`, async () => {
      const m = make(q(from));
      await m.model.load();
      await m.model.ask();
      expect(m.calls).toEqual(['mine']);
    });
  }

  it('sends nothing before the status is read', async () => {
    const m = make(q(null));
    await m.model.ask();
    expect(m.calls).toEqual([]);
  });

  it('a second tap while busy sends nothing', async () => {
    let release = (_: MyQualification): void => undefined;
    const m = make(q(null), () => new Promise<MyQualification>((r) => (release = r)));
    await m.model.load();
    const first = m.model.ask();
    const second = m.model.ask();
    expect(m.model.store.get().busy).toBe(true);
    release(q('pending'));
    await Promise.all([first, second]);
    expect(m.calls).toEqual(['mine', 'request']);
  });

  it('a missing profile is said and linked to', async () => {
    const m = make(q(null), () => Promise.reject(refusal(422, 'VALIDATION_FAILED', { field: 'profile' })));
    await m.model.load();
    await m.model.ask();
    expect(m.model.store.get()).toMatchObject({ busy: false, needsProfile: true, failed: false });
    m.model.goProfile();
    expect(m.router.current()).toBe('/settings/profile');
  });

  it('a refusal naming another field is an ordinary failure', async () => {
    const m = make(q(null), () => Promise.reject(refusal(422, 'VALIDATION_FAILED', { field: 'other' })));
    await m.model.load();
    await m.model.ask();
    expect(m.model.store.get()).toMatchObject({ needsProfile: false, failed: true });
  });

  it('a failure keeps the status, so the button stays, and the next tap asks again', async () => {
    let tries = 0;
    const m = make(q(null), async () => (++tries === 1 ? Promise.reject(new TypeError('offline')) : q('pending')));
    await m.model.load();
    await m.model.ask();
    expect(m.model.store.get()).toMatchObject({ phase: 'ready', busy: false, failed: true, standing: q(null) });
    await m.model.ask();
    expect(m.model.store.get()).toMatchObject({ failed: false, standing: q('pending') });
  });

  it('FEATURE_OFF reads off, on the read and on the request', async () => {
    const off = () => Promise.reject(refusal(404, 'FEATURE_OFF'));
    const read = make(q(null), undefined, off);
    await read.model.load();
    expect(read.model.store.get().phase).toBe('off');
    const ask = make(q(null), off);
    await ask.model.load();
    await ask.model.ask();
    expect(ask.model.store.get().phase).toBe('off');
  });

  it('a failed read is an error that can be read again', async () => {
    let tries = 0;
    const m = make(q(null), undefined, async () => (++tries === 1 ? Promise.reject(new TypeError('offline')) : q('verified')));
    await m.model.load();
    expect(m.model.store.get().phase).toBe('error');
    await m.model.load();
    expect(m.model.store.get()).toMatchObject({ phase: 'ready', standing: q('verified') });
  });
});
