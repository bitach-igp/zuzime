// TST-ADM-1694 (T-1694): pins on config/flags.json (the registry FlagService and StaticFlags read through loadRegistry).
// (1) Every money flag defaults off in production, and a flag whose key reads like money cannot enter the
// registry unclassified. (2) The flags that default on are exactly the allow-list below.
// Changing a list in this file is an owner decision: ask the owner before editing it, never edit it to make
// a red run green. AGENTS.md names the same two default-on flags.
import { describe, expect, it } from 'vitest';
import { loadRegistry } from '../billing/capabilities.ts';
import { isMoneyFlag } from './service.ts';

const ASK = 'Ask the owner before changing this list in apps/api/src/flags/registry-pins.test.ts.';

/** Flags that move or gate money (or its bookkeeping); each must default off in production. */
const MONEY_FLAGS: readonly string[] = [
  'billing.stripe',
  'billing.applePay',
  'billing.googlePay',
  'billing.monthlyFee',
  'esim.airalo',
  'esim.holafly',
  'insurance.coverGenius',
  'wallet.enabled',
  'wallet.subAccounts',
  'wallet.perDiem',
  'wallet.perDiemLoads',
  'wallet.funderLink',
  'wallet.pass',
  'card.virtual',
  'card.physical',
  'card.pushProvisioning',
  'card.webPushProvisioning',
  'card.agentic',
  'card.paymentPasskey',
  'p2p.enabled',
  'p2p.scanCode',
  'p2p.contactPick',
  'fx.enabled',
  'fx.secondProvider',
  'payouts.nium',
  'funding.ach',
  'funding.rtp',
  'institutions.money',
  'institutions.perDiemFunding',
  'institutions.selfServe',
  'institutions.kyb.checks',
  'institutions.deposits',
  'institutions.bankFeed',
  'institutions.usBanking',
  'institutions.usBankingRecon',
  'ledger.projection',
  'ledger.projection.cardAuthorizations',
  'notify.projectionNotices',
  'mcp.money.propose',
  'il.payinit',
  'bit.interop',
  'phase1.requestLink',
];

/**
 * Flags whose key matches the money-ish word list below but that were reviewed and are not money flags.
 * They are held to (2) like every other flag: default-on only if the allow-list says so. An entry whose key no longer matches
 * the word list is stale and fails (e).
 */
const REVIEWED_NOT_MONEY: readonly string[] = [
  'phase1.sendWizard', // refuses a send that lacks recipient facts; changes no amount, fee or limit
  'us.openbanking1033', // 1033 data access: reads account data, moves no money
];

/** A new key matching any of these words (case-insensitive substring) must be classified above, in MONEY_FLAGS or REVIEWED_NOT_MONEY. */
const MONEY_ISH = [
  'wallet', 'card', 'p2p', 'fx', 'payout', 'pay', 'funding', 'funder', 'fund', 'ledger', 'institution', 'money', 'esim', 'insurance',
  'billing', 'stripe', 'ach', 'rtp', 'transfer', 'fee', 'deposit', 'bank', 'send', 'refund', 'credit', 'balance', 'perdiem',
  'allowance', 'charge', 'load', 'topup', 'remit', 'escrow', 'invoice', 'subscription', 'price', 'currency', 'ils', 'usd', 'request',
  'wire', 'cash', 'withdraw', 'settle', 'collect', 'dues', 'donat', 'purse', 'pisp', 'iban', 'swift', 'paybox', 'interop',
];
const looksLikeMoney = (key: string): boolean => MONEY_ISH.some((w) => key.toLowerCase().includes(w));

/** The only flags that may default on in production (AGENTS.md, new feature flags). */
const DEFAULT_ON_ALLOW_LIST: readonly string[] = ['auth.passkey.primary', 'ui.hebrew'];

const rows = loadRegistry();
const byKey = new Map(rows.map((r) => [r.key, r]));

describe('config/flags.json pins (T-1694)', () => {
  it('has unique keys and a real boolean defaultProd on every row', () => {
    const keys = rows.map((r) => r.key);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i), 'duplicate flag keys').toEqual([]);
    expect(rows.filter((r) => typeof r.defaultProd !== 'boolean').map((r) => r.key), 'flags whose defaultProd is not a boolean').toEqual([]);
  });

  it('the three lists name only flags that exist, and no flag is in both money and reviewed-not-money', () => {
    for (const key of [...MONEY_FLAGS, ...REVIEWED_NOT_MONEY, ...DEFAULT_ON_ALLOW_LIST]) expect(byKey.has(key), `${key} is in a list of registry-pins.test.ts but not in config/flags.json. ${ASK}`).toBe(true);
    expect(MONEY_FLAGS.filter((k) => REVIEWED_NOT_MONEY.includes(k)), 'in both MONEY_FLAGS and REVIEWED_NOT_MONEY').toEqual([]);
    expect(new Set(MONEY_FLAGS).size).toBe(MONEY_FLAGS.length);
  });

  it('(1) every money flag defaults off in production', () => {
    const on = MONEY_FLAGS.filter((k) => byKey.get(k)?.defaultProd !== false);
    expect(on, `Money flag(s) ${on.join(', ')} must have defaultProd false in config/flags.json. A money flag is turned on only by a two-person flip, never by its default. ${ASK}`).toEqual([]);
  });

  it('(1) every flag the API treats as a money flag is classified as one', () => {
    const missing = rows.map((r) => r.key).filter((k) => isMoneyFlag(k) && !MONEY_FLAGS.includes(k));
    expect(missing, `Flag(s) ${missing.join(', ')} match MONEY_FLAG in flags/service.ts but are not in MONEY_FLAGS. Add them there (they must default off). ${ASK}`).toEqual([]);
  });

  it('every reviewed-not-money entry still matches the money-ish word list (no stale entries)', () => {
    const stale = REVIEWED_NOT_MONEY.filter((k) => !looksLikeMoney(k));
    expect(stale, `REVIEWED_NOT_MONEY entr(ies) ${stale.join(', ')} no longer match the money-ish word list; remove them. ${ASK}`).toEqual([]);
  });

  it('(1) a flag whose key reads like money cannot enter the registry unclassified', () => {
    const unclassified = rows.map((r) => r.key).filter((k) => looksLikeMoney(k) && !MONEY_FLAGS.includes(k) && !REVIEWED_NOT_MONEY.includes(k));
    expect(unclassified, `Flag(s) ${unclassified.join(', ')} look like money flags but are in neither MONEY_FLAGS nor REVIEWED_NOT_MONEY. Classify each (a money flag must default off). ${ASK}`).toEqual([]);
  });

  it('(2) the flags that default on are exactly the allow-list', () => {
    const on = rows.filter((r) => r.defaultProd === true).map((r) => r.key).sort();
    const extra = on.filter((k) => !DEFAULT_ON_ALLOW_LIST.includes(k));
    const gone = DEFAULT_ON_ALLOW_LIST.filter((k) => !on.includes(k));
    expect(extra, `Flag(s) ${extra.join(', ')} default on in production but are not in DEFAULT_ON_ALLOW_LIST. New flags default false. ${ASK}`).toEqual([]);
    expect(gone, `Allow-listed flag(s) ${gone.join(', ')} no longer default on (or no longer exist). ${ASK}`).toEqual([]);
    expect(on).toEqual([...DEFAULT_ON_ALLOW_LIST].sort());
  });

  it('institutions.perDiemFunding is a money flag that is off, and its trigger names its cards and its runbook (T-2305, TST-INS-029)', () => {
    expect(isMoneyFlag('institutions.perDiemFunding')).toBe(true);
    expect(byKey.get('institutions.perDiemFunding')).toMatchObject({ defaultProd: false });
    const trigger = (byKey.get('institutions.perDiemFunding') as unknown as { turnOnTrigger: string }).turnOnTrigger;
    for (const w of ['institutions.usBanking', 'wallet.perDiem', 'T-2304', 'T-2305', 'T-2320', 'docs/runbooks/RUN-19-first-non-profit.md']) expect(trigger).toContain(w);
  });

  it('no allow-listed default-on flag is a money flag', () => {
    const both = DEFAULT_ON_ALLOW_LIST.filter((k) => MONEY_FLAGS.includes(k) || isMoneyFlag(k));
    expect(both, `Default-on flag(s) ${both.join(', ')} are money flags. ${ASK}`).toEqual([]);
  });
});
