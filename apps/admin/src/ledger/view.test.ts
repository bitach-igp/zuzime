// A04 Ledger explorer (T-1809, REQ-LED-001): what the search asks for, signs, sums per currency, owners, and the two pages.
import fs from 'node:fs';
import { money } from '@zuz/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Types from '../data/types.ts';
import type { AdminData, LedgerJournal, LedgerPosting } from '../data/types.ts';
import { CLUB_OWNER, ledgerErrorWords, moreHref, ownerOf, searchFrom, signed, sumsOf, unbalanced } from './view.ts';

const ID = '01932e5a-0000-7000-8000-0000000e0001';
const OTHER = '01932e5a-0000-7000-8000-0000000e0002';
const TRANSFER = '01932e5a-0000-7000-8000-0000000e0003';
const NOA = '01932e5a-0000-7000-8000-000000000001';
const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const posting = (minor: bigint, over: Partial<LedgerPosting> = {}): LedgerPosting => ({ accountId: '01932e5a-0000-7000-8000-0000000e1001', accountType: 'wallet', ownerPartyId: NOA, amount: money(minor, 'USD'), ...over });
const partner = { accountId: '01932e5a-0000-7000-8000-0000000e1002', accountType: 'partner_settlement', ownerPartyId: CLUB_OWNER };
const journal = (over: Partial<LedgerJournal> = {}): LedgerJournal => ({ id: ID, kind: 'load', effectiveAt: '2026-11-10T09:00:00Z', createdAt: '2026-11-10T09:00:05Z', postings: [posting(500n, partner), posting(-500n)], ...over });

describe('the search', () => {
  it('is only a form before anything is asked', () => {
    expect(searchFrom({})).toEqual({ state: 'none' });
  });

  it('asks for a kind when none, or an unknown one, is chosen', () => {
    for (const kind of [undefined, '', 'toString', 'transferId']) expect(searchFrom({ kind, id: ID }), String(kind)).toEqual({ state: 'problem', problems: ['kind'] });
  });

  it('asks for an id when it is not a uuid', () => {
    for (const id of [undefined, '', 'noa', `${ID}0`, '../customers', '%_']) expect(searchFrom({ kind: 'journal', id }), String(id)).toEqual({ state: 'problem', problems: ['id'] });
    expect(searchFrom({ kind: '', id: '' })).toEqual({ state: 'problem', problems: ['kind', 'id'] });
  });

  it('reads each valid kind', () => {
    expect(searchFrom({ kind: 'journal', id: ` ${ID} ` })).toEqual({ state: 'journal', id: ID });
    expect(searchFrom({ kind: 'transfer', id: ID })).toEqual({ state: 'list', kind: 'transfer', filter: { by: 'transferId', id: ID } });
    expect(searchFrom({ kind: 'party', id: ID })).toEqual({ state: 'list', kind: 'party', filter: { by: 'partyId', id: ID } });
    expect(searchFrom({ kind: 'account', id: ID })).toEqual({ state: 'list', kind: 'account', filter: { by: 'accountId', id: ID } });
  });

  it('carries the cursor of the next page as the API wrote it', () => {
    expect(moreHref('party', ID, 'a+b/c=&d')).toBe(`/ledger?kind=party&id=${ID}&cursor=a%2Bb%2Fc%3D%26d`);
  });
});

describe('amounts', () => {
  it('shows a debit with a plus and a credit with a minus', () => {
    expect(signed(money(500n, 'USD'))).toBe('+$5.00');
    expect(signed(money(-123_456n, 'ILS'))).toBe('−₪1,234.56');
    expect(signed(money(0n, 'USD'))).toBe('$0.00');
    expect(signed(money(9_007_199_254_740_993n, 'USD'))).toBe('+$90,071,992,547,409.93');
  });

  it('sums each currency by itself', () => {
    expect(sumsOf(journal())).toEqual([money(0n, 'USD')]);
    const two = journal({ postings: [posting(500n), posting(-1_800n, { amount: money(-1_800n, 'ILS') }), posting(-500n), posting(1_800n, { amount: money(1_800n, 'ILS') })] });
    expect(sumsOf(two)).toEqual([money(0n, 'USD'), money(0n, 'ILS')]);
    expect(unbalanced(two)).toEqual([]);
  });

  it('finds a currency that is off, even when the two currencies cancel each other', () => {
    expect(unbalanced(journal({ postings: [posting(500n), posting(-500n, { amount: money(-500n, 'ILS') })] }))).toEqual([money(500n, 'USD'), money(-500n, 'ILS')]);
    expect(unbalanced(journal({ postings: [posting(9_007_199_254_740_993n), posting(-9_007_199_254_740_992n)] }))).toEqual([money(1n, 'USD')]);
  });
});

describe('the owner of an account', () => {
  it('is the club for the system owner, which is the API’s own constant', () => {
    expect(ownerOf(posting(1n, partner))).toEqual({ kind: 'club' });
    expect(fs.readFileSync(new URL('../../../api/src/ledger/accounts.ts', import.meta.url), 'utf8')).toContain(`SYSTEM_OWNER = '${CLUB_OWNER}'`);
  });

  it('is a member for a wallet, an institution for its own account types, and either for a pending account', () => {
    expect(ownerOf(posting(1n))).toEqual({ kind: 'member', id: NOA });
    for (const accountType of ['institution_master', 'payout_reserve']) expect(ownerOf(posting(1n, { accountType, ownerPartyId: YESHIVA }))).toEqual({ kind: 'institution', id: YESHIVA });
    expect(ownerOf(posting(1n, { accountType: 'pending' }))).toEqual({ kind: 'either', id: NOA });
  });

  it('is the club when the answer has no owner, whatever the account type', () => {
    for (const accountType of ['partner_settlement', 'pending', 'wallet']) expect(ownerOf(posting(1n, { accountType, ownerPartyId: undefined }))).toEqual({ kind: 'club' });
  });
});

// The pages over a faked data layer and signed-in actor.
let data: AdminData;
let actor = { subject: 'zvi', roles: ['finance'] };
let errors: typeof Types;
beforeEach(async () => {
  vi.resetModules();
  errors = await import('../data/types.ts'); // after the reset, so the pages and the test share one error class
  const { memoryAdminData } = await import('../data/memory.ts');
  actor = { subject: 'zvi', roles: ['finance'] };
  data = memoryAdminData();
  vi.doMock('../data/index.ts', () => ({ getAdminData: async () => data }));
  vi.doMock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => actor }));
});
afterEach(() => {
  vi.doUnmock('../data/index.ts');
  vi.doUnmock('../ui/actor.ts');
});
const search = async (sp: Record<string, string | string[]> = {}) => {
  const { default: Page } = await import('../../app/ledger/page.tsx');
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(sp) }));
};
const open = async (journalId: string) => {
  const { default: Page } = await import('../../app/ledger/[journalId]/page.tsx');
  return renderToStaticMarkup(await Page({ params: Promise.resolve({ journalId }) }));
};
const holds = (j: LedgerJournal) => (data = { ...data, getLedgerJournal: async () => j });
const refuses = (code: 'FORBIDDEN' | 'INVALID' | 'UNAVAILABLE' | 'NOT_FOUND') => {
  const refuse = async () => {
    throw new errors.AdminDataError(code, 'detail of the API');
  };
  data = { ...data, getLedgerJournal: refuse, listLedgerJournals: refuse };
};

describe('the explorer page', () => {
  it('is a GET form that reads nothing until it is sent', async () => {
    const list = vi.fn();
    data = { ...data, listLedgerJournals: list, getLedgerJournal: list };
    const html = await search();
    expect(html).toMatch(/<form [^>]*action="\/ledger" method="get"/);
    expect(html).not.toContain('role="alert"');
    expect(list).not.toHaveBeenCalled();
  });

  it('says what is wrong with a search and sends nothing', async () => {
    const list = vi.fn();
    data = { ...data, listLedgerJournals: list };
    const html = await search({ kind: '', id: '<b>x</b>' });
    expect(html.match(/<li class="tag red">/g)).toHaveLength(2);
    expect(html).not.toContain('<b>x</b>');
    expect(list).not.toHaveBeenCalled();
  });

  it('opens a journal id on its own page', async () => {
    const e = (await search({ kind: 'journal', id: ID }).catch((x: unknown) => x)) as { digest?: string };
    expect(e.digest).toContain(`;/ledger/${ID};`);
  });

  it('lists the journals in the API’s order with a More link that carries the cursor, and none on the last page', async () => {
    const list = vi.fn(async () => ({ items: [journal(), journal({ id: OTHER, kind: '<i>hold</i>', reversesId: ID })], nextCursor: 'c/1' }));
    data = { ...data, listLedgerJournals: list };
    const html = await search({ kind: 'party', id: NOA, cursor: 'c/0' });
    expect(list).toHaveBeenCalledWith({ by: 'partyId', id: NOA }, 'c/0', actor);
    expect(html.indexOf(`href="/ledger/${ID}"`)).toBeGreaterThan(0);
    expect(html.indexOf(`href="/ledger/${OTHER}"`)).toBeGreaterThan(html.indexOf(`href="/ledger/${ID}"`));
    expect(html).toContain('&lt;i&gt;hold&lt;/i&gt;');
    expect(html).toContain(`href="/ledger?kind=party&amp;id=${NOA}&amp;cursor=c%2F1"`);
    data = { ...data, listLedgerJournals: async () => ({ items: [] }) };
    const last = await search({ kind: 'party', id: NOA });
    expect(last).toContain('No journals');
    expect(last).not.toContain('cursor=');
  });

  it('marks a listed journal that does not sum to zero', async () => {
    data = { ...data, listLedgerJournals: async () => ({ items: [journal({ postings: [posting(1n)] })] }) };
    expect(await search({ kind: 'account', id: ID })).toContain('does not balance');
  });

  it('says who may read the ledger when the API refuses, and that nothing was read on any other failure', async () => {
    for (const code of ['FORBIDDEN', 'INVALID', 'UNAVAILABLE'] as const) {
      refuses(code);
      const html = await search({ kind: 'party', id: NOA });
      expect(html, code).toContain(ledgerErrorWords(code));
      expect(html, code).not.toContain('detail of the API');
      expect(html, code).not.toContain('No journals');
    }
    expect(ledgerErrorWords('FORBIDDEN')).toContain('Only Zuz finance may read the ledger');
    expect(new Set(['FORBIDDEN', 'INVALID', 'UNAVAILABLE'].map(ledgerErrorWords)).size).toBe(3);
  });
});

describe('the journal page', () => {
  it('shows kind, times, links, each posting with its sign and a zero sum with no alert', async () => {
    holds(journal({ kind: '<b>load</b>', transferId: TRANSFER, reversesId: OTHER, reversedById: NOA }));
    const html = await open(ID);
    expect(html).toContain('&lt;b&gt;load&lt;/b&gt;');
    expect(html).toContain('2026-11-10 09:00:00 UTC');
    expect(html).toContain('2026-11-10 09:00:05 UTC');
    expect(html).toContain(`href="/ledger?kind=transfer&amp;id=${TRANSFER}"`);
    expect(html).toContain(`href="/ledger/${OTHER}"`);
    expect(html).toContain(`href="/ledger/${NOA}"`);
    expect(html).toContain(`href="/customers/${NOA}"`);
    expect(html).toContain('<td>+$5.00</td>');
    expect(html).toContain('<td>−$5.00</td>');
    expect(html).toContain('partner settlement');
    expect(html).toContain('The club');
    expect(html).not.toContain(`/customers/${CLUB_OWNER}`);
    expect(html).not.toContain('role="alert"');
    expect(html).not.toMatch(/<h1>[^<]*01932e5a/);
  });

  it('shows a red line that names the journal and the currency when a sum is not zero', async () => {
    holds(journal({ postings: [posting(500n), posting(-499n), posting(7n, { amount: money(7n, 'ILS') }), posting(-7n, { amount: money(-7n, 'ILS') })] }));
    const html = await open(ID);
    const line = /<p class="tag red" role="alert">(.*?)<\/p>/.exec(html)?.[1];
    expect(line).toContain(ID);
    expect(line).toContain('USD');
    expect(line).toContain('+$0.01');
    expect(line).not.toContain('ILS');
  });

  it('names the club when the answer has no owner, and links an institution to its own page', async () => {
    holds(journal({ postings: [posting(5n, { ownerPartyId: undefined }), posting(-5n, { accountType: 'institution_master', ownerPartyId: YESHIVA })] }));
    const html = await open(ID);
    expect(html).toContain('The club');
    expect(html).toContain(`href="/institutions/${YESHIVA}"`);
    expect(html).not.toContain('/customers/');
  });

  it('is not found for an unknown id, and for a malformed one with no read', async () => {
    refuses('NOT_FOUND');
    await expect(open(ID)).rejects.toMatchObject({ digest: expect.stringContaining('404') });
    const get = vi.fn();
    data = { ...data, getLedgerJournal: get };
    await expect(open('..%2Fcustomers')).rejects.toMatchObject({ digest: expect.stringContaining('404') });
    expect(get).not.toHaveBeenCalled();
  });

  it('says who may read it when the API refuses, and that it was not read when there is no answer', async () => {
    for (const code of ['FORBIDDEN', 'UNAVAILABLE'] as const) {
      refuses(code);
      const html = await open(ID);
      expect(html, code).toContain(ledgerErrorWords(code));
      expect(html, code).not.toContain('<table');
    }
  });
});
