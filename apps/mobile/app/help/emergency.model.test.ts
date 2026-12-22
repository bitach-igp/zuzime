import { describe, expect, it } from 'vitest';
import { recordingOpener, type Opener } from '../../src/linking.ts';
import type { SupportContacts } from '../../src/support.ts';
import { createEmergencyModel } from './emergency.model.ts';

const support: SupportContacts = { email: 'support@zuzime.com', helpLine: '+97231234567', whatsapp: '+972501234567', emergency: '+97239999999', faqUrl: 'https://help.example' };

describe('M32 emergency (T-1856)', () => {
  it('one tap dials at once and calls no API', () => {
    const opener = recordingOpener();
    const m = createEmergencyModel({ opener, support });
    void m.callForHelp();
    // Dialled before anything could be awaited, from a model that is given no API, device or session.
    expect(opener.opened).toEqual(['tel:+97239999999']);
    expect(m.available).toBe(true);
    expect(m.store.get().dialFailed).toBe(false);
  });

  it('a second tap dials again', async () => {
    const opened: string[] = [];
    // The first opening never answers: it must not hold back the next tap.
    const opener: Opener = { openURL: (url) => (opened.push(url), new Promise<void>(() => undefined)), openSettings: async () => undefined };
    const m = createEmergencyModel({ opener, support });
    void m.callForHelp();
    void m.callForHelp();
    expect(opened).toEqual(['tel:+97239999999', 'tel:+97239999999']);
  });

  it('with no number nothing is dialled (T-1267)', async () => {
    for (const none of [{ email: 'support@zuzime.com', helpLine: '+97231234567' }, { email: 'support@zuzime.com', emergency: '' }]) {
      const opener = recordingOpener();
      const m = createEmergencyModel({ opener, support: none });
      expect(m.available).toBe(false);
      await m.callForHelp();
      expect(opener.opened).toEqual([]);
    }
  });

  it('the opener failing shows the number to dial by hand', async () => {
    let fail = true;
    const opener: Opener = { openURL: () => (fail ? Promise.reject(new Error('no dialler')) : Promise.resolve()), openSettings: async () => undefined };
    const m = createEmergencyModel({ opener, support });
    await m.callForHelp();
    expect(m.store.get().dialFailed).toBe(true);
    fail = false;
    await m.callForHelp();
    expect(m.store.get().dialFailed).toBe(false);
  });
});
