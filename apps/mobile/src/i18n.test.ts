// T-0013 (CLUB-37): the Hebrew copy mirrors the English one key for key and placeholder for
// placeholder, and no Hebrew string forces a run left to right with an embedding or override character.
import { describe, expect, it } from 'vitest';
import { COPY, type CopyKey } from './i18n.ts';

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('Hebrew copy (T-0013)', () => {
  it('has every English key, and no key English lacks', () => {
    expect(Object.keys(COPY.he).sort()).toEqual(Object.keys(COPY.en).sort());
  });

  it('keeps the same placeholders in every string, and no string is empty', () => {
    for (const key of Object.keys(COPY.en) as CopyKey[]) {
      expect(placeholders(COPY.he[key]), key).toEqual(placeholders(COPY.en[key]));
      expect(COPY.he[key].trim(), key).not.toBe('');
    }
  });

  it('contains no left-to-right embedding, override or isolate character', () => {
    const LTR_FORCING = /[‪‭⁦]/;
    const offenders = (Object.entries(COPY.he) as [CopyKey, string][]).filter(([, v]) => LTR_FORCING.test(v)).map(([k]) => k);
    expect(offenders).toEqual([]);
  });

  it('no Hebrew string is the English one left untranslated, except the listed payment-method names (T-0678)', () => {
    const same = (Object.keys(COPY.en) as CopyKey[]).filter((k) => COPY.he[k] === COPY.en[k] && /[A-Za-z]{3,}/.test(COPY.en[k].replace(/\{\w+\}/g, '')));
    // Brand names of payment methods, written the same in Hebrew.
    expect(same.sort()).toEqual(['fund.method.apple_pay', 'fund.method.google_pay']);
  });
});


// T-1191 (REQ-CRD-011, TST-CRD-011): no member-visible string names the banking provider, and the wallet copy never
// claims the wallet sheet shows Zuz (it shows the card issuer unless a dedicated BIN is bought; docs/vendors/crowded/white-label.md).
describe('branding guard (T-1191)', () => {
  const PROVIDER = /crowded/i;
  const PROVIDER_DOMAIN = /crowdedfinance|crowdedme/i;
  const strings = (['en', 'he'] as const).flatMap((lang) => (Object.entries(COPY[lang]) as [CopyKey, string][]).map(([key, text]) => ({ lang, key, text })));

  it('no English or Hebrew string contains the provider name in any case, or its domain', () => {
    expect(strings.length).toBeGreaterThan(1000);
    expect(strings.filter((s) => PROVIDER.test(s.text) || PROVIDER_DOMAIN.test(s.text)).map((s) => `${s.lang}:${s.key}`)).toEqual([]);
  });

  it('the scan itself catches the name in any case and in a domain', () => {
    for (const bad of ['Crowded', 'CROWDED', 'crowded', 'pay at crowdedfinance.com']) expect(PROVIDER.test(bad) || PROVIDER_DOMAIN.test(bad)).toBe(true);
  });

  it.each(['common.error.generic', 'common.error.unavailable', 'kyc.unavailable', 'pay.error.ratesUnavailable', 'profile.unavailable', 'home.unavailable'] as const)(
    'the refusal and provider-unavailable text %s names no vendor in either language',
    (key) => {
      for (const lang of ['en', 'he'] as const) expect(COPY[lang][key], `${lang}:${key}`).not.toMatch(PROVIDER);
    },
  );

  it('the add-to-wallet copy makes no "shows Zuz" claim', () => {
    const keys = (Object.keys(COPY.en) as CopyKey[]).filter((k) => k.startsWith('card.addToWallet.') || k.startsWith('card.wallet.') || k.startsWith('card.tokens.'));
    expect(keys.length).toBeGreaterThanOrEqual(8);
    for (const key of keys) for (const lang of ['en', 'he'] as const) expect(COPY[lang][key], `${lang}:${key}`).not.toMatch(/zuz|זוז/i);
  });
});

describe('physical card order copy (T-1772, REQ-CRD-011)', () => {
  it('has the new lines in both languages, naming no provider or issuer', () => {
    for (const key of ['card.physical.unavailable', 'card.physical.unconfirmed', 'card.physical.earlier', 'card.physical.settling', 'card.physical.unread', 'card.physical.closed', 'card.lost.body.noReplacement'] as const) {
      for (const locale of ['en', 'he'] as const) expect(COPY[locale][key], `${locale} ${key}`).not.toMatch(/crowded|issuer|provider|processor|bank/i);
    }
  });

  it('tells an order with no answer without the Hebrew words for approval', () => {
    for (const key of ['card.physical.unconfirmed', 'card.physical.earlier'] as const) expect(COPY.he[key], key).not.toMatch(/אושר|לאשר/);
  });

  it('after a closed card says that another can be ordered', () => {
    expect(COPY.en['card.physical.closed']).toMatch(/order/i);
    expect(COPY.he['card.physical.closed']).toMatch(/להזמין/);
  });
});

describe('new virtual card copy (T-1778, REQ-CRD-011)', () => {
  const KEYS = ['card.new.action', 'card.new.title', 'card.new.body', 'card.new.done', 'card.new.exists', 'card.new.unconfirmed'] as const;

  it('has each line in both languages, naming no provider or issuer', () => {
    for (const key of KEYS) {
      expect(COPY.en[key], key).not.toMatch(/crowded|issuer|provider|processor|bank/i);
      expect(COPY.he[key], key).toMatch(/[א-ת]/);
      expect(COPY.he[key], key).not.toMatch(/crowded|בנק|מנפיק|ספק/i);
    }
  });

  it('a card not confirmed names the button to press again', () => {
    for (const locale of ['en', 'he'] as const) expect(COPY[locale]['card.new.unconfirmed']).toContain(COPY[locale]['card.new.action']);
  });
});

describe('TST-UX-001 the copy of the new screens (T-1942)', () => {
  const NEW: Partial<Record<CopyKey, string>> = {
    'home.action.add': 'Add',
    'home.action.send': 'Send',
    'home.action.requests': 'Request',
    'home.action.convert': 'Convert',
    'home.purse.available.ILS': 'Shekels available',
    'home.purse.available.USD': 'Dollars available',
    'home.openSettings': 'Settings',
    'settings.title': 'Settings',
    'settings.edit': 'Edit',
    'settings.name.hint': 'How people see you',
    'settings.name.none': 'Add your name',
    'settings.group.money': 'Money',
    'settings.group.you': 'About you',
    'settings.group.app': 'App',
    'settings.group.more': 'More',
    'settings.value.ILS': 'Shekels',
    'settings.value.USD': 'Dollars',
    'settings.value.as_sent': 'As sent',
    'settings.qualification.pending': 'In review',
    'settings.qualification.verified': 'Approved',
    'settings.qualification.needs_more': 'More needed',
    'settings.qualification.rejected': 'Not approved',
    'tx.when.stateAndTime': '{state} · {when}',
    'pay.amount.dollars': 'Dollars',
    'pay.amount.shekels': 'Shekels',
    'pay.amount.member': 'Zuz member',
    'pay.amount.change': 'Change',
    'pay.amount.requestInstead': 'Request it instead',
  };

  it('has each line in English, and in Hebrew letters', () => {
    for (const [key, text] of Object.entries(NEW) as [CopyKey, string][]) {
      expect(COPY.en[key], key).toBe(text);
      // A line that is only placeholders and a mark has no words to translate.
      if (/[A-Za-z]{3,}/.test(text.replace(/\{\w+\}/g, ''))) expect(COPY.he[key], key).toMatch(/[א-ת]/);
      else expect(COPY.he[key], key).toBe(text);
    }
  });
});

describe('TST-PAY-008 who sees a member\'s name (T-1748)', () => {
  it('says that the people they pay see it, as do the people who pay them or are asked to', () => {
    expect(COPY.en['name.subtitle']).toBe('People you pay, people who pay you and people you ask to pay see your first name and the first letter of your last name.');
    for (const words of [/שאתם משלמים/, /שמשלם לכם/, /שביקשתם ממנו לשלם/]) expect(COPY.he['name.subtitle']).toMatch(words);
  });

  it('no line about the name speaks only of the people who pay', () => {
    expect([COPY.en['name.preview'], COPY.en['name.notSet'], COPY.en['settings.name.hint']]).toEqual(['Others will see: {name}', 'Others see no name yet.', 'How people see you']);
    for (const key of ['name.preview', 'name.notSet', 'settings.name.hint'] as const) expect(COPY.he[key], key).not.toMatch(/שמשלם לכם|משלמים לכם/);
  });
});

describe('TST-WAL-008 the labels of a card purchase (T-1773)', () => {
  it('names the category and the country in both languages', () => {
    expect([COPY.en['tx.category'], COPY.en['tx.country']]).toEqual(['Category', 'Country']);
    for (const key of ['tx.category', 'tx.country'] as const) expect(COPY.he[key], key).toMatch(/^[א-ת]+$/);
  });
});
