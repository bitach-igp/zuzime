// T-0532 "Your name" (screen rows of TST-PAY-008): saving "Avi" and "Example" shows "Avi E."; the screen checks
// the name the way the API does, so digits never leave the phone; an API refusal shows as words on its field;
// a failure keeps what the member typed.
import { describe, expect, it } from 'vitest';
import { ApiError } from '@zuz/sdk';
import type { DisplayName, DisplayNameApi } from '../../src/api.ts';
import { checkName, createNameModel, preview } from './name.model.ts';

function fake(initial: DisplayName = {}, fail?: unknown) {
  const calls: { firstName: string; lastName?: string | undefined }[] = [];
  let current = initial;
  const api: DisplayNameApi = {
    async get() {
      return current;
    },
    async set(firstName, lastName) {
      calls.push({ firstName, lastName });
      if (fail) throw fail;
      const lastInitial = lastName ? [...lastName][0]!.toLocaleUpperCase() : undefined;
      current = { displayName: lastInitial ? `${firstName} ${lastInitial}.` : firstName, firstName, ...(lastInitial ? { lastInitial } : {}) };
      return current;
    },
  };
  return { api, calls };
}

describe('Your name (T-0532)', () => {
  it('saving "Avi" and "Example" shows "Avi E.", and the preview says so before saving', async () => {
    const { api, calls } = fake();
    const m = createNameModel({ displayName: api });
    await m.load();
    expect(m.store.get()).toMatchObject({ status: 'ready', current: undefined, firstName: '' });
    m.setFirstName('  Avi ');
    m.setLastName('Example');
    expect(preview(m.store.get().firstName, m.store.get().lastName)).toBe('Avi E.');
    await m.save();
    expect(calls).toEqual([{ firstName: 'Avi', lastName: 'Example' }]);
    expect(m.store.get()).toMatchObject({ current: 'Avi E.', notice: 'name.saved', lastName: 'E', saving: false });
  });

  it('reopens with the first name and the letter that is kept; saving again, or a new first name, keeps the letter (T-1936)', async () => {
    const { api, calls } = fake({ displayName: 'Avi E.', firstName: 'Avi', lastInitial: 'E' });
    const m = createNameModel({ displayName: api });
    await m.load();
    expect(m.store.get()).toMatchObject({ current: 'Avi E.', firstName: 'Avi', lastName: 'E' });
    expect(preview(m.store.get().firstName, m.store.get().lastName)).toBe('Avi E.');
    await m.save();
    m.setFirstName('Avraham');
    await m.save();
    expect(calls).toEqual([{ firstName: 'Avi', lastName: 'E' }, { firstName: 'Avraham', lastName: 'E' }]);
    expect(m.store.get()).toMatchObject({ current: 'Avraham E.', lastName: 'E' });
  });

  it('a Hebrew letter comes back as it is; clearing the last name shows the first name alone (T-1936)', async () => {
    const { api, calls } = fake({ displayName: 'נועה כ.', firstName: 'נועה', lastInitial: 'כ' });
    const m = createNameModel({ displayName: api });
    await m.load();
    expect(m.store.get().lastName).toBe('כ');
    m.setLastName('');
    await m.save();
    expect(calls).toEqual([{ firstName: 'נועה', lastName: undefined }]);
    expect(m.store.get()).toMatchObject({ current: 'נועה', lastName: '' });
  });

  it('a name with digits, a URL or an emoji is refused before the call', async () => {
    expect(checkName('Avi2', '')).toEqual(['firstName']);
    expect(checkName('https://x.example', '')).toEqual(['firstName']);
    expect(checkName('Avi 🙂', '')).toEqual(['firstName']);
    expect(checkName('Avi', 'Ex4mple')).toEqual(['lastName']);
    expect(checkName('נועה', 'כ״ץ')).toEqual([]);
    const { api, calls } = fake();
    const m = createNameModel({ displayName: api });
    await m.load();
    m.setFirstName('Avi2');
    await m.save();
    expect(calls).toEqual([]);
    expect(m.store.get().problems).toEqual(['firstName']);
  });

  it('an API refusal shows on its field; any other failure says so and keeps what was typed', async () => {
    const refused = new ApiError(422, { type: 'about:blank', title: 'Invalid', status: 422, code: 'VALIDATION_FAILED', field: 'lastName' } as never);
    const r = createNameModel({ displayName: fake({}, refused).api });
    await r.load();
    r.setFirstName('Avi');
    r.setLastName('Example');
    await r.save();
    expect(r.store.get()).toMatchObject({ problems: ['lastName'], saving: false });
    const down = createNameModel({ displayName: fake({}, new ApiError(503, { type: 'about:blank', title: 'Down', status: 503, code: 'PROVIDER_UNAVAILABLE' } as never)).api });
    await down.load();
    down.setFirstName('Avi');
    await down.save();
    expect(down.store.get()).toMatchObject({ error: 'name.saveFailed', firstName: 'Avi', saving: false });
  });

  it('Retry after a failed save saves what was typed, a new last name or a cleared one; it never puts the old letter back (T-1936)', async () => {
    for (const typed of ['Levi', '']) {
      const { api, calls } = fake({ displayName: 'Avi E.', firstName: 'Avi', lastInitial: 'E' });
      const set = api.set;
      let down = true;
      const m = createNameModel({ displayName: { get: () => api.get(), set: (f, l) => (down ? Promise.reject(new Error('down')) : set(f, l)) } });
      await m.load();
      m.setLastName(typed);
      await m.save();
      expect(m.store.get()).toMatchObject({ error: 'name.saveFailed', lastName: typed });
      down = false;
      await m.retry();
      expect(calls).toEqual([{ firstName: 'Avi', lastName: typed || undefined }]);
      expect(m.store.get()).toMatchObject({ current: typed ? 'Avi L.' : 'Avi', notice: 'name.saved', error: undefined });
    }
  });

  it('Retry after a failed load loads again (T-1936)', async () => {
    const { api, calls } = fake({ displayName: 'Avi E.', firstName: 'Avi', lastInitial: 'E' });
    let down = true;
    const m = createNameModel({ displayName: { get: () => (down ? Promise.reject(new Error('down')) : api.get()), set: (f, l) => api.set(f, l) } });
    await m.load();
    expect(m.store.get().status).toBe('error');
    down = false;
    await m.retry();
    expect(m.store.get()).toMatchObject({ status: 'ready', firstName: 'Avi', lastName: 'E', error: undefined });
    expect(calls).toEqual([]);
  });

  it('a name typed while a save is on its way stays (T-1936)', async () => {
    const { api } = fake({ displayName: 'Avi E.', firstName: 'Avi', lastInitial: 'E' });
    const m = createNameModel({ displayName: api });
    await m.load();
    const saving = m.save();
    m.setLastName('Levi');
    await saving;
    expect(m.store.get()).toMatchObject({ current: 'Avi E.', firstName: 'Avi', lastName: 'Levi', saving: false });
  });
});
