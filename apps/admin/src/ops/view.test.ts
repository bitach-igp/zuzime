// T-0931 A12 Ops queue (TST-ADM-005, TST-INS-015 at the screen): each kind in plain words and in the queue's order;
// support acts on nothing, a decided case offers nothing, a suspense credit is never offered Resolve and only
// finance record it; the note is 1 to 500 characters; a suspense case prefills the deposit form with its credit
// in bigint, and a payload that is not a credit prefills nothing; the filter ignores what it does not know. A decision
// carries the version of the case on the screen, and a case that changed since is shown as it is now (T-2001).
import { readFileSync } from 'node:fs';
import { createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import { AdminDataError, type AdminActor, type AdminData, type OpsCase } from '../data/types.ts';
import { memoryAdminData } from '../data/memory.ts';
import { actionsFor, caseLink, depositPrefill, errorWords, filterFrom, groupByKind, hintOf, KIND_WORDS, KINDS, parseNote, reasonWords } from './view.ts';

const held = vi.hoisted(() => ({ data: undefined as unknown as AdminData, actor: undefined as unknown as AdminActor }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => held.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => held.actor }));

const suspense = (over: Partial<OpsCase> = {}): OpsCase => ({
  id: 'case-s',
  kind: 'suspense',
  severity: 'high',
  status: 'open',
  summary: 'ILS 5,000.00 by masav, no payment reference',
  payload: { reason: 'no_reference', provider: 'bank', creditId: 'c-1', rail: 'masav', amount: { minor: '9007199254740993', currency: 'ILS' }, bankReference: 'MSV-1', valueDate: '2026-11-09', remitterReference: '<a href="x">pay</a>' },
  openedAt: '2026-11-10T06:00:00Z',
  version: 'a1'.repeat(16),
  ...over,
});
const OPS = { subject: 'ops-1', roles: ['admin', 'ops'] };
const FIN = { subject: 'fin-1', roles: ['admin', 'finance'] };
const SUPPORT = { subject: 'sup-1', roles: ['admin', 'support'] };
const OPS_ONLY = { subject: 'ops-2', roles: ['ops'] };
const FIN_ONLY = { subject: 'fin-2', roles: ['finance'] };

describe('T-0931 ops queue model', () => {
  it('names every kind in plain words and groups the queue in its order, skipping empty kinds', () => {
    for (const k of KINDS) expect(KIND_WORDS[k].label, k).toMatch(/^[A-Z][A-Za-z ,-]+$/);
    const breakCase = suspense({ id: 'b', kind: 'balance_break', payload: {} });
    expect(groupByKind([breakCase, suspense()]).map((g) => [g.kind, g.cases.length])).toEqual([
      ['suspense', 1],
      ['balance_break', 1],
    ]);
    expect(reasonWords('no_reference')).toMatch(/no payment reference/);
    expect(reasonWords({ toString: () => 'no_reference' })).toBeUndefined();
  });

  it('T-1340: the per-diem and allowance kinds follow fx_conversion_unclear, each in words that name no provider and say what resolving does', () => {
    const eight = ['per_diem_move_stuck', 'per_diem_move_resume_blocked', 'per_diem_credit_stuck', 'allowance_rail_conflict', 'allowance_resume_blocked', 'allowance_payment_conflict', 'allowance_late_leg', 'perdiem_owner_rejected'] as const;
    expect(KINDS.slice(KINDS.indexOf('fx_conversion_unclear') + 1, KINDS.indexOf('fx_conversion_unclear') + 1 + eight.length)).toEqual(eight);
    for (const k of KINDS) {
      expect(KIND_WORDS[k].label.length, k).toBeGreaterThan(0);
      expect(KIND_WORDS[k].hint.length, k).toBeGreaterThan(0);
    }
    for (const k of eight) expect(`${KIND_WORDS[k].label} ${KIND_WORDS[k].hint}`, k).not.toMatch(/crowded|stripe/i);
    expect(KIND_WORDS.per_diem_move_resume_blocked.hint).toContain("reopens on the job's next run");
    expect(KIND_WORDS.per_diem_move_stuck.hint).toContain('No staff action can clear a held leg yet');
    expect(KIND_WORDS.allowance_late_leg.hint).toContain('may send it to the bank');
    const fx = suspense({ id: 'f', kind: 'fx_conversion_unclear', payload: {} });
    const move = suspense({ id: 'm', kind: 'per_diem_move_stuck', payload: {} });
    expect(groupByKind([move, fx]).map((g) => g.kind)).toEqual(['fx_conversion_unclear', 'per_diem_move_stuck']);
    const late = suspense({ id: 'l', kind: 'allowance_late_leg', payload: {} });
    expect(actionsFor(late, OPS)).toEqual({ assign: true, resolve: true, dismiss: true, record: false });
    expect(actionsFor(late, SUPPORT)).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
  });

  it('T-1338: the two per-diem closure kinds follow T-1340\'s, each with words, no provider named, and the open-unconfirmed hint says when to resolve', () => {
    expect(KINDS.slice(KINDS.indexOf('perdiem_owner_rejected') + 1, KINDS.indexOf('per_diem_closure_blocked') + 1)).toEqual(['per_diem_open_unconfirmed', 'per_diem_closure_blocked']);
    for (const k of KINDS) {
      expect(KIND_WORDS[k].label.length, k).toBeGreaterThan(0);
      expect(KIND_WORDS[k].hint.length, k).toBeGreaterThan(0);
    }
    for (const k of ['per_diem_open_unconfirmed', 'per_diem_closure_blocked'] as const) expect(`${KIND_WORDS[k].label} ${KIND_WORDS[k].hint}`, k).not.toMatch(/crowded|stripe/i);
    expect(KIND_WORDS.per_diem_open_unconfirmed.label).toBe('Per-diem open unconfirmed');
    expect(KIND_WORDS.per_diem_open_unconfirmed.hint).toContain('only after the bank confirms no account');
    expect(KIND_WORDS.per_diem_open_unconfirmed.hint).toContain('Ask the bank only once this case shows');
    expect(KIND_WORDS.per_diem_open_unconfirmed.hint).toContain('has had time to settle');
    expect(KIND_WORDS.per_diem_closure_blocked.label).toBe('Closure waiting on a per-diem');
    expect(KIND_WORDS.per_diem_closure_blocked.hint).toContain('Resolving this case changes nothing by itself');
    const open = suspense({ id: 'u', kind: 'per_diem_open_unconfirmed', payload: {} });
    expect(actionsFor(open, OPS)).toEqual({ assign: true, resolve: true, dismiss: true, record: false });
    expect(actionsFor(open, SUPPORT)).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
  });

  it('offers actions by kind, status and role: support nothing, a suspense credit no Resolve, Record to finance only', () => {
    expect(actionsFor(suspense(), SUPPORT)).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
    expect(actionsFor(suspense(), OPS)).toEqual({ assign: true, resolve: false, dismiss: true, record: false });
    expect(actionsFor(suspense(), FIN)).toEqual({ assign: true, resolve: false, dismiss: true, record: true });
    expect(actionsFor(suspense({ kind: 'balance_break', payload: {} }), FIN)).toEqual({ assign: true, resolve: true, dismiss: true, record: false });
    expect(actionsFor(suspense({ status: 'investigating', assignedTo: 'ops-1' }), OPS).assign).toBe(false);
    for (const status of ['resolved', 'dismissed'] as const) expect(actionsFor(suspense({ status }), FIN)).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
    // A suspense payload that is not a credit cannot be recorded from.
    expect(actionsFor(suspense({ payload: { reason: 'no_reference' } }), FIN).record).toBe(false);
  });

  it('a note is 1 to 500 characters once trimmed', () => {
    expect(parseNote('  Returned to sender  ')).toEqual({ ok: true, note: 'Returned to sender' });
    expect(parseNote('   ')).toEqual({ ok: false, problem: 'note_missing' });
    expect(parseNote(undefined)).toEqual({ ok: false, problem: 'note_missing' });
    expect(parseNote('x'.repeat(500))).toMatchObject({ ok: true });
    expect(parseNote('x'.repeat(501))).toEqual({ ok: false, problem: 'note_too_long' });
    expect(errorWords('note_missing')).toMatch(/note/);
  });

  it("a suspense case prefills the deposit form with its credit, in bigint, the remitter's text kept as text", () => {
    expect(depositPrefill(suspense({ payload: { ...suspense().payload, institutionId: 'inst-1' } }))).toEqual({
      caseId: 'case-s',
      amount: money(9_007_199_254_740_993n, 'ILS'),
      rail: 'masav',
      bankReference: 'MSV-1',
      valueDate: '2026-11-09',
      remitterReference: '<a href="x">pay</a>',
      institutionId: 'inst-1',
    });
    expect(depositPrefill(suspense({ kind: 'deposit_not_on_statement' }))).toBeUndefined();
    const bad = suspense().payload;
    for (const payload of [{ ...bad, rail: 'swift' }, { ...bad, amount: { minor: '-5', currency: 'ILS' } }, { ...bad, amount: { minor: '5', currency: 'EUR' } }, { ...bad, valueDate: 'yesterday' }, { ...bad, bankReference: '' }]) {
      expect(depositPrefill(suspense({ payload })), JSON.stringify(payload)).toBeUndefined();
    }
  });

  it('the filter keeps known kinds and statuses and "mine", and drops anything else', () => {
    expect(filterFrom({ kind: 'suspense', status: 'open', mine: '1' })).toEqual({ kind: 'suspense', status: 'open', mine: true });
    expect(filterFrom({ kind: 'structuring', status: 'cleared', mine: 'yes' })).toEqual({});
  });

  it('recorded from its case, the credit resolves the case when a second finance member approves it; rejected, it frees the case', async () => {
    const data = memoryAdminData();
    const now = new Date('2026-11-10T09:00:00Z');
    const [c] = await data.listOpsCases({ kind: 'suspense' }, FIN);
    const prefill = depositPrefill(c!)!;
    const inst = (await data.listInstitutions())[0]!.id;
    await expect(data.decideOpsCase(c!.id, 'resolved', 'it is theirs', c!.version, OPS, now)).rejects.toMatchObject({ code: 'INVALID' });
    const first = await data.recordDeposit(inst, { ...prefill, key: 'k-1' }, FIN, now);
    expect((await data.getOpsCase(c!.id))!.payload).toMatchObject({ depositId: first.id });
    await data.decideDeposit(first.id, 'reject', { subject: 'fin-2', roles: ['finance'] }, 'Wrong institution', now);
    expect((await data.getOpsCase(c!.id))!.payload).not.toHaveProperty('depositId');
    const second = await data.recordDeposit(inst, { ...prefill, key: 'k-2' }, FIN, now);
    await data.decideDeposit(second.id, 'approve', { subject: 'fin-2', roles: ['finance'] }, undefined, now);
    expect(await data.getOpsCase(c!.id)).toMatchObject({ status: 'resolved', note: `Recorded as deposit ${second.id}` });
    expect(await data.listOpsCases({ mine: true }, OPS)).toEqual([]);
    expect((await data.assignOpsCase('01932e5a-0000-7000-8000-0000000c5002', OPS, now)).assignedTo).toBe('ops-1');
    expect((await data.listOpsCases({ mine: true }, OPS)).map((x) => x.kind)).toEqual(['balance_break']);
    await expect(data.assignOpsCase('01932e5a-0000-7000-8000-0000000c5002', SUPPORT, now)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('T-1444: the three projection kinds close the queue, each with words that name no provider, and are groupable and filterable', () => {
    const three = ['projection_break', 'projection_stale', 'projection_row_changed'] as const;
    expect(KINDS.slice(KINDS.indexOf('per_diem_closure_blocked') + 1, KINDS.indexOf('per_diem_closure_blocked') + 4)).toEqual(three);
    for (const k of three) {
      expect(KIND_WORDS[k].label, k).toMatch(/^[A-Z][A-Za-z ,-]+$/);
      expect(`${KIND_WORDS[k].label} ${KIND_WORDS[k].hint}`, k).not.toMatch(/crowded|stripe/i);
      expect(KIND_WORDS[k].hint, k).toContain('RUN-03');
      expect(filterFrom({ kind: k }), k).toEqual({ kind: k });
      expect(groupByKind([suspense({ id: k, kind: k, payload: {} })]).map((g) => g.kind), k).toEqual([k]);
    }
    const c = suspense({ id: 'p', kind: 'projection_break', payload: {} });
    expect(actionsFor(c, OPS)).toEqual({ assign: true, resolve: true, dismiss: true, record: false });
    expect(actionsFor(c, SUPPORT)).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
  });

  it('T-1446: projection_authorization_rejected closes the queue, with words that name no provider, and is groupable and filterable', () => {
    const k = 'projection_authorization_rejected';
    expect(KINDS.slice(KINDS.indexOf(k))).toEqual([k, 'projection_authorization_unavailable', 'projection_authorization_failing']);
    expect(KIND_WORDS[k].label).toMatch(/^[A-Z][A-Za-z ,-]+$/);
    expect(`${KIND_WORDS[k].label} ${KIND_WORDS[k].hint}`).not.toMatch(/crowded|stripe/i);
    expect(KIND_WORDS[k].hint).toContain('RUN-03');
    expect(filterFrom({ kind: k })).toEqual({ kind: k });
    expect(groupByKind([suspense({ id: k, kind: k, payload: {} })]).map((g) => g.kind)).toEqual([k]);
  });

  it('T-1464: projection_authorization_unavailable closes the queue, with words that name no provider and RUN-03, and is groupable and filterable', () => {
    const k = 'projection_authorization_unavailable';
    expect(KINDS.slice(KINDS.indexOf(k))).toEqual([k, 'projection_authorization_failing']);
    expect(KIND_WORDS[k].label).toMatch(/^[A-Z][A-Za-z ,-]+$/);
    expect(`${KIND_WORDS[k].label} ${KIND_WORDS[k].hint}`).not.toMatch(/crowded|stripe/i);
    expect(KIND_WORDS[k].hint).toContain('RUN-03');
    expect(filterFrom({ kind: k })).toEqual({ kind: k });
    expect(groupByKind([suspense({ id: k, kind: k, payload: {} })]).map((g) => g.kind)).toEqual([k]);
    expect(actionsFor(suspense({ id: 'u', kind: k, payload: {} }), SUPPORT)).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
  });

  it('T-1468: projection_authorization_failing closes the queue, with words that name no provider and RUN-03, and is groupable and filterable; support only reads', () => {
    const k = 'projection_authorization_failing';
    expect(KINDS[KINDS.length - 1]).toBe(k);
    expect(KIND_WORDS[k].label).toMatch(/^[A-Z][A-Za-z ,-]+$/);
    expect(`${KIND_WORDS[k].label} ${KIND_WORDS[k].hint}`).not.toMatch(/crowded|stripe/i);
    expect(KIND_WORDS[k].hint).toContain('RUN-03');
    expect(filterFrom({ kind: k })).toEqual({ kind: k });
    expect(groupByKind([suspense({ id: k, kind: k, payload: {} })]).map((g) => g.kind)).toEqual([k]);
    expect(actionsFor(suspense({ id: 'f', kind: k, payload: {} }), SUPPORT)).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
  });

  it('T-1766: every kind has a label and a hint; the six others say what to check first, that a decision only closes the review, and name no provider', () => {
    for (const k of Object.keys(KIND_WORDS) as (keyof typeof KIND_WORDS)[]) {
      expect(KINDS.filter((x) => x === k), k).toHaveLength(1);
      expect(KIND_WORDS[k].label.length, k).toBeGreaterThan(0);
      expect(KIND_WORDS[k].hint.length, k).toBeGreaterThan(0);
    }
    const six = ['payout_stranded', 'platform_fee_charge_unconfirmed', 'membership_orphan_subscription', 'fx_rate_deviation', 'subaccount_quota_full', 'apple_revoke_failed'] as const;
    for (const k of six) {
      expect(KINDS, k).toContain(k);
      expect(KIND_WORDS[k]?.label, k).toMatch(/^[A-Z][A-Za-z ,-]+$/);
      expect(`${KIND_WORDS[k].label} ${KIND_WORDS[k].hint}`, k).not.toMatch(/crowded|stripe/i);
      expect(KIND_WORDS[k].hint, k).toContain('Before you decide');
      expect(KIND_WORDS[k].hint, k).toContain('Resolving and dismissing only close this review');
      expect(filterFrom({ kind: k }), k).toEqual({ kind: k });
      expect(actionsFor(suspense({ id: k, kind: k, payload: {} }), OPS), k).toEqual({ assign: true, resolve: true, dismiss: true, record: false });
      expect(actionsFor(suspense({ id: k, kind: k, payload: {} }), SUPPORT), k).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
    }
    expect(KIND_WORDS.payout_stranded.hint).toContain('shows failed and its journal is reversed');
    expect(KIND_WORDS.payout_stranded.hint).toContain('RUN-01');
    expect(KIND_WORDS.platform_fee_charge_unconfirmed.hint).toContain('never charges again');
    expect(KIND_WORDS.fx_rate_deviation.hint).toContain('the next refused offer reopens it');
    expect(KIND_WORDS.subaccount_quota_full.hint).toContain('next refusal while the quota is full reopens it');
    expect(KIND_WORDS.apple_revoke_failed.hint).toContain('asks Apple nothing');
    for (const k of ['payout_stranded', 'platform_fee_charge_unconfirmed', 'membership_orphan_subscription', 'apple_revoke_failed'] as const) expect(KIND_WORDS[k].hint, k).toContain('is not reopened');
  });

  it('T-1968: the unclear conversion hint covers a returned reserve as well as a held one', () => {
    expect(KIND_WORDS.fx_conversion_unclear.hint).toContain('held or was returned by a ledger correction');
    expect(KIND_WORDS.fx_conversion_unclear.hint).toContain('RUN-03');
  });

  it('T-1765: the ten load kinds follow the payouts, each with a label and a hint that say what to check and what a decision does, and name no provider', () => {
    const ten = ['load_credit_refused', 'load_unknown', 'load_returned_after_release', 'load_paid_twice', 'load_paid_after_expiry', 'load_paid_after_failure', 'load_member_closed', 'load_member_closed_refund_failed', 'load_member_closed_returned', 'load_account_conflict'] as const;
    expect(KINDS.slice(KINDS.indexOf('payout_webhook_unmatched') + 1, KINDS.indexOf('balance_break'))).toEqual(ten);
    for (const k of ten) {
      expect(KIND_WORDS[k].label, k).toMatch(/^[A-Z][A-Za-z ,-]+$/);
      expect(`${KIND_WORDS[k].label} ${KIND_WORDS[k].hint}`, k).not.toMatch(/crowded|stripe/i);
      expect(KIND_WORDS[k].hint, k).toContain('Resolving and dismissing');
      expect(KIND_WORDS[k].hint, k).toMatch(/reopen/);
      expect(filterFrom({ kind: k }), k).toEqual({ kind: k });
      expect(groupByKind([suspense({ id: k, kind: k, payload: {} })]).map((g) => g.kind), k).toEqual([k]);
      expect(actionsFor(suspense({ id: k, kind: k, payload: {} }), OPS), k).toEqual({ assign: true, resolve: true, dismiss: true, record: false });
      expect(actionsFor(suspense({ id: k, kind: k, payload: {} }), SUPPORT), k).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
    }
    expect(new Set(ten.map((k) => KIND_WORDS[k].label)).size).toBe(ten.length);
    const releasing = ten.filter((k) => KIND_WORDS[k].hint.includes('do the same thing: the load goes on'));
    expect(releasing).toEqual(['load_credit_refused', 'load_unknown']);
    for (const k of ten) if (!releasing.includes(k)) expect(KIND_WORDS[k].hint, k).toContain('Resolving and dismissing only close this review');
    for (const k of ['load_member_closed', 'load_account_conflict'] as const) expect(KIND_WORDS[k].hint, k).toContain('is not reopened');
    expect(KIND_WORDS.load_account_conflict.hint).toContain('decide it only once the account link is corrected');
    expect(KIND_WORDS.load_credit_refused.hint).toContain('RUN-12');
    // A refusal for a closed member opens this kind too, and then nothing was returned: the label claims no return and the hint tells the two apart.
    expect(KIND_WORDS.load_returned_after_release.label).not.toMatch(/return/i);
    expect(KIND_WORDS.load_returned_after_release.hint).toMatch(/MEMBER_CLOSED: when this case opened the provider had reported no return/);
    expect(KIND_WORDS.load_returned_after_release.hint).toContain('Any other code: the provider reported');
    // The case does not follow what happens later, so the hint asks for today's state before anyone pays.
    expect(KIND_WORDS.load_returned_after_release.hint).toMatch(/Before anyone repays the payer, check .*wallet.*other cases.*suspense.*already repaid by a return or by our own refund/);
  });

  it('T-2088 (TST-WAL-016): the stuck top-up follows the refund to pay by hand, and its hint says what each decision does and what to read first', () => {
    const k = 'per_diem_topup_stuck' as const;
    expect(KINDS[KINDS.indexOf('closure_refund_by_hand') + 1]).toBe(k);
    const { label, hint } = KIND_WORDS[k];
    expect(label).toBe('Per-diem top-up stuck');
    expect(hint).toContain('Resolving lets Zuz send a new attempt after a refusal');
    expect(hint).toContain('Read the bank before resolving an attempt that is pending or unanswered: such an attempt is never replaced');
    expect(hint).toContain('Dismissing sends none: no new attempt, and an unanswered one is not asked for again');
    expect(hint).toMatch(/Dismiss before anyone pays by hand, .*read the bank again/);
    expect(hint).toContain('a dismissed one never is');
    expect(`${label} ${hint}`).not.toMatch(/crowded|stripe/i);
    expect(filterFrom({ kind: k })).toEqual({ kind: k });
    expect(actionsFor(suspense({ id: k, kind: k, payload: {} }), OPS)).toEqual({ assign: true, resolve: true, dismiss: true, record: false });
    expect(KIND_WORDS.load_returned_after_release.hint).toMatch(/after_topup, .*per-diem.*no Zuz wallet was credited/);
    // T-2270: nothing more is asked of the bank, and where a person reads whether the payment was made.
    expect(KIND_WORDS.load_returned_after_release.hint).toMatch(/no further payment for that load.*stays pending.*memo that starts with topup:/);
  });

  it('T-2232: the words of a payment on a failed load cover a load that ended and a load still open with a reversed journal', () => {
    const { label, hint } = KIND_WORDS.load_paid_after_failure;
    expect(label).toBe('Payment on an ended load or a reversed journal');
    expect(hint).toContain('had failed, or was cancelled or reversed');
    expect(hint).toContain('still open with a reversed journal');
    expect(hint).toContain('journal_reversed');
    expect(hint).toContain('deciding this case does not end it');
    expect(hint).toContain("check the load's journals and the member's wallet");
  });

  it('T-2394 (TST-WAL-016): the hint says what `repaid` in the payload means, and to check it before anything is refunded', () => {
    expect(KIND_WORDS.load_paid_after_failure.hint).toMatch(/A payload with repaid means finance recorded that the payer has the money back: check that before anything is refunded, so that it is not paid twice\./);
  });

  it('T-1833: the two eSIM kinds have a label and a hint that says what to check before anything else', () => {
    const { addon_fulfilment_unknown: unknown, addon_refund_closed: closed } = KIND_WORDS;
    expect(unknown.label).toBe('Travel eSIM purchase, outcome unknown');
    expect(unknown.hint).toContain("Check the vendor's own order list for the description addon:{orderId}:0");
    expect(unknown.hint).toContain('then settle the order');
    expect(unknown.hint).toContain('Do not buy again');
    expect(closed.label).toBe('Travel eSIM refund, closed account');
    expect(closed.hint).toContain('the refund was not posted');
    expect(closed.hint).toContain('Finance decides with the member');
  });

  it('T-2132: a closure refund to pay by hand has its own line, names no provider, and says when its case can be decided', () => {
    const k = 'closure_refund_by_hand' as const;
    expect(KIND_WORDS[k].label).toBe('Closure refund to pay by hand');
    expect(KIND_WORDS[k].hint).toContain('The amount stays set aside');
    expect(KIND_WORDS[k].hint).toContain('Zuz does not send this refund to the funding provider again');
    expect(KIND_WORDS[k].hint).toContain('If the case says the provider has this refund too, check it at the provider before anything is paid');
    expect(KIND_WORDS[k].hint).toContain('cannot be resolved or dismissed while the refund is open');
    // The page's words for a refused decision cover this case too.
    expect(errorWords('INVALID')).toContain('a closure refund case is decided only once its refund has ended');
    expect(KIND_WORDS[k].hint).not.toMatch(/crowded|stripe/i);
    expect(filterFrom({ kind: k })).toEqual({ kind: k });
    expect(groupByKind([suspense({ id: k, kind: k, payload: {} })]).map((g) => g.kind)).toEqual([k]);
  });

  it('T-2135: the case of a refund to pay by hand links to the refund’s page, and names the runbook', () => {
    const transferId = '01932e5a-0000-7000-8000-00000000cf01';
    const c = suspense({ kind: 'closure_refund_by_hand', payload: { transferId } });
    expect(caseLink(c)).toEqual({ href: `/closure-refunds/${transferId}`, words: 'Open the refund' });
    expect(caseLink({ ...c, payload: { transferId: '../team' } })).toBeUndefined();
    expect(caseLink({ ...c, payload: {} })).toBeUndefined();
    expect(caseLink({ ...c, kind: 'fx_conversion_unclear' })).toBeUndefined();
    expect(KIND_WORDS.closure_refund_by_hand.hint).toContain('RUN-17');
  });

  it('T-2165: the case of a payout with an unknown outcome links to the held payouts, and says what to ask the bank by', () => {
    const c = suspense({ kind: 'payout_outcome_unknown', payload: { transferId: '01932e5a-0000-7000-8000-00000000fa01' } });
    expect(caseLink(c)).toEqual({ href: '/payouts/held', words: 'Open the held payouts' });
    expect(caseLink({ ...c, payload: {} })).toEqual({ href: '/payouts/held', words: 'Open the held payouts' });
    expect(hintOf(c)).toContain('ask the bank named in this case by the payout’s key or its reference');
    expect(hintOf(c)).toContain('held payouts page');
    expect(hintOf(c)).not.toMatch(/not.paid|no such payout/i);
  });

  it('T-2392 (TST-WAL-016, TST-ADM-005): the two cases of a per-diem load link to the page that ends it, and say to read the bank first', () => {
    for (const kind of ['per_diem_topup_stuck', 'load_returned_after_release'] as const) {
      const c = suspense({ kind, payload: {} });
      expect(caseLink(c), kind).toEqual({ href: '/loads/topup-ends', words: 'Open the per-diem loads' });
      expect(hintOf(c), kind).toContain('A dismissed load is ended on the per-diem loads page, by two finance members: read the bank first');
    }
  });

  it('T-2003: the kinds, their words and the enum of the contract are one set', () => {
    const contract = /^ {4}OpsCaseKind:\n {6}type: string\n {6}enum: \[([^\]]+)\]/m.exec(readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8'))![1]!.split(/,\s*/).sort();
    expect([...KINDS].sort()).toEqual(contract);
    expect(Object.keys(KIND_WORDS).sort()).toEqual(contract);
  });

  it('T-2003: the US fee and funding kinds follow payout_account_mismatch, in words that say what to check and what a decision does, and name no provider', () => {
    const two = ['us_fee_collection', 'us_funding_failed'] as const;
    expect(KINDS.slice(KINDS.indexOf('payout_account_mismatch') + 1, KINDS.indexOf('payout_account_mismatch') + 3)).toEqual(two);
    expect(two.map((k) => KIND_WORDS[k].label)).toEqual(['US fee payment to check', 'US funding request to check']);
    for (const k of two) {
      expect(KIND_WORDS[k].hint, k).not.toMatch(/crowded|stripe/i);
      expect(KIND_WORDS[k].hint, k).toContain('Resolving and dismissing only close this review');
      expect(KIND_WORDS[k].hint, k).toContain('RUN-09');
      expect(filterFrom({ kind: k }), k).toEqual({ kind: k });
      expect(groupByKind([suspense({ id: k, kind: k, payload: {} })]).map((g) => g.kind), k).toEqual([k]);
      expect(actionsFor(suspense({ id: k, kind: k, payload: {} }), OPS), k).toEqual({ assign: true, resolve: true, dismiss: true, record: false });
      expect(actionsFor(suspense({ id: k, kind: k, payload: {} }), SUPPORT), k).toEqual({ assign: false, resolve: false, dismiss: false, record: false });
    }
    const [fee, funding] = [KIND_WORDS.us_fee_collection.hint, KIND_WORDS.us_funding_failed.hint];
    for (const reason of ['amount_mismatch', 'paid_twice', 'refunded', 'paid_after_waive', 'recorded_for_another_fee', 'page_unclear', 'page_not_linked']) expect(fee).toContain(reason);
    // T-2114: a payment reference counts for one fee.
    expect(fee).toContain('recorded_for_another_fee: the payment is already recorded for another fee, so the fee named now was not marked paid');
    expect(fee).toContain('Compare the payment at the provider with both fees and settle it by hand');
    // T-2015: the fee may have been paid first either way.
    expect(fee).toContain('paid_twice: the fee was already paid, from a Zuz wallet or at the provider; first check that the earlier payment still stands');
    // T-2018: what a returned payment leaves, and what a person does about it.
    expect(fee).toContain('returned: the money of a recorded payment went back, and the fee keeps its status');
    expect(fee).toContain('look for another payment of the fee that stands');
    expect(fee).toContain('the money is still owed: keep this case open and assigned');
    expect(fee).toContain('agree with the member how it is paid');
    expect(fee).toContain('Do not bill it again from the console, which bills every active member');
    expect(fee).toContain("A later payment on the fee's own page counts for the fee and opens no fee case");
    expect(fee).toContain('paid_after_return: the provider lists a returned or refunded payment as paid again');
    expect(fee).not.toMatch(/still reads paid|bill the member again/);
    expect(fee).toContain('Compare the fee with the payment and the payment pages at the provider');
    expect(fee).toContain("refunded there by the institution's finance staff");
    expect(fee).toContain('no payment page is made and no fee is marked paid');
    expect(fee).toContain('The same fee or payment with the same reason is not reopened');
    for (const reason of ['send_unknown', 'rejected', 'returned', '_after_posting']) expect(funding).toContain(reason);
    expect(funding).toMatch(/Read the payment at the bank before anything is sent again: a new request needs a new quote and a second approver/);
    expect(funding).toContain('The same request with the same reason is not reopened');
    // A deposit can have posted whatever the reason says, and a page named in a case can be the fee's own.
    expect(funding).toContain('Whatever the reason, first look for a deposit of this amount');
    expect(funding).toContain('needs a ledger correction');
    expect(fee).toContain("a page named here can be the fee's own");
  });
});

describe('T-2001: a decision counts for the case on the screen', () => {
  const NOW = new Date('2026-11-10T09:00:00Z');
  let id: string;
  beforeEach(async () => {
    held.data = memoryAdminData();
    held.actor = OPS;
    id = (await held.data.listOpsCases({ kind: 'suspense' }, OPS))[0]!.id;
  });
  const page = async (searchParams: Record<string, string> = {}) => {
    const { default: Page } = await import('../../app/ops/[caseId]/page.tsx');
    return renderToStaticMarkup(await Page({ params: Promise.resolve({ caseId: id }), searchParams: Promise.resolve(searchParams) }));
  };
  const shownVersion = (html: string) => /<input(?=[^>]*type="hidden")(?=[^>]*name="version")[^>]*value="([^"]*)"/.exec(html)?.[1];
  const post = async (fields: Record<string, string>) => {
    const { POST } = await import('../../app/ops/[caseId]/actions/route.ts');
    const r = await POST(new Request('https://admin.example/x', { method: 'POST', body: new URLSearchParams(fields) }), { params: Promise.resolve({ caseId: id }) });
    return new URL(r.headers.get('location')!, 'https://admin.example').searchParams;
  };
  const decide = (version: string | undefined) => post({ action: 'decide', decision: 'dismissed', note: 'Returned to the sender', ...(version === undefined ? {} : { version }) });
  /** Finance record the credit: the case names its deposit from then on. */
  const record = async () => held.data.recordDeposit((await held.data.listInstitutions())[0]!.id, { ...depositPrefill((await held.data.getOpsCase(id))!)!, key: 'k-1' }, FIN, NOW);

  it('the page carries the version it shows and the decision sends it', async () => {
    const { version } = (await held.data.getOpsCase(id))!;
    expect(shownVersion(await page())).toBe(version);
    const sent = vi.spyOn(held.data, 'decideOpsCase');
    expect((await decide(version)).get('done')).toBe('dismissed');
    expect(sent.mock.calls[0]!.slice(0, 4)).toEqual([id, 'dismissed', 'Returned to the sender', version]);
  });

  it('a case that changed since is not decided: the page says so, shows the new facts and carries the new version, which is taken', async () => {
    const old = shownVersion(await page());
    const deposit = await record();
    const back = await decide(old);
    expect([...back]).toEqual([['error', 'case_changed']]);
    expect(await held.data.getOpsCase(id)).toMatchObject({ status: 'investigating' });
    const html = await page({ error: back.get('error')! });
    expect(html).toContain(errorWords('case_changed'));
    expect(errorWords('case_changed')).toMatch(/changed since you opened it/);
    expect(html).toContain(`<dt>depositId</dt><dd>${deposit.id}</dd>`);
    const now = shownVersion(html);
    expect(now).not.toBe(old);
    expect((await decide(now)).get('done')).toBe('dismissed');
  });

  it('a form without a version decides nothing; other conflicts keep their own words', async () => {
    const sent = vi.spyOn(held.data, 'decideOpsCase');
    expect((await decide(undefined)).get('error')).toBe('version_missing');
    expect(sent).not.toHaveBeenCalled();
    expect(errorWords('version_missing')).toMatch(/Nothing changed/);
    sent.mockRejectedValue(new AdminDataError('CONFLICT', 'This case is already resolved'));
    expect((await decide('a1'.repeat(16))).get('error')).toBe('CONFLICT');
  });

  it('the kept note is keyed to the signed-in person and the case', async () => {
    const { default: Page } = await import('../../app/ops/[caseId]/page.tsx');
    const { KeepNote } = await import('../../app/ops/[caseId]/KeepNote.tsx');
    const find = (n: ReactNode): unknown[] => {
      if (Array.isArray(n)) return n.flatMap(find);
      if (!isValidElement<{ children?: ReactNode }>(n)) return [];
      return n.type === KeepNote ? [n.props] : find(n.props.children);
    };
    expect(find(await Page({ params: Promise.resolve({ caseId: id }), searchParams: Promise.resolve({}) }))).toEqual([{ caseId: id, subject: OPS.subject }]);
  });

  it('assigning a case keeps its version', async () => {
    const { version } = (await held.data.getOpsCase(id))!;
    expect((await held.data.assignOpsCase(id, OPS, NOW)).version).toBe(version);
  });
});

describe('T-2162: the case of a membership request that got no answer', () => {
  const orphan = (payload: Record<string, unknown>) => suspense({ id: 'case-m', kind: 'membership_orphan_subscription', payload });
  const unconfirmed = orphan({ membershipId: 'm-1', memberPartyId: 'p-1', funderPartyId: 'p-2', reason: 'REQUEST_UNCONFIRMED' });
  const ended = orphan({ memberPartyId: 'p-1', subscriptionId: 'sub_1', reason: 'PROVIDER_UNAVAILABLE' });

  it('its hint names the membership and the customer and says what resolving does; the case of an ended subscription keeps its own', () => {
    const hint = hintOf(unconfirmed);
    expect(hint).toContain('membershipId');
    expect(hint).toMatch(/customer .*funderPartyId/);
    expect(hint).not.toContain('subscription id');
    expect(hint).toContain('with none for this request, the request ends');
    expect(hint).toContain('with one, it is linked and the membership is active');
    expect(hint).toContain('With more than one, or no answer, the case stays open');
    expect(hint).toContain('a live one that no membership accounts for');
    expect(hint).toContain('In the first half hour after the case opens');
    expect(hint).toContain('This case is only resolved: it cannot be dismissed');
    expect(hint).not.toContain('Dismissing');
    expect(hint).not.toMatch(/crowded|stripe/i);
    expect(hintOf(ended)).toBe(KIND_WORDS.membership_orphan_subscription.hint);
    expect(hintOf(ended)).toContain('by the subscription id in the payload');
    expect(hintOf(suspense())).toBe(KIND_WORDS.suspense.hint);
  });

  it('only finance or an admin is offered Resolve on it, and no one Dismiss (T-2259)', () => {
    expect(actionsFor(unconfirmed, OPS_ONLY)).toMatchObject({ resolve: false, dismiss: false });
    expect(actionsFor(unconfirmed, FIN_ONLY)).toMatchObject({ resolve: true, dismiss: false });
    expect(actionsFor(unconfirmed, OPS)).toMatchObject({ resolve: true, dismiss: false });
    expect(actionsFor(ended, OPS_ONLY)).toMatchObject({ resolve: true, dismiss: true });
  });

  it('the case page has no Dismiss button on it, and says who resolves it to one who cannot (T-2259)', async () => {
    held.data = memoryAdminData();
    const { default: Page } = await import('../../app/ops/[caseId]/page.tsx');
    const render = async (c: OpsCase, actor: typeof FIN) => {
      held.actor = actor;
      vi.spyOn(held.data, 'getOpsCase').mockResolvedValueOnce(c);
      return renderToStaticMarkup(await Page({ params: Promise.resolve({ caseId: c.id }), searchParams: Promise.resolve({}) }));
    };
    const finance = await render(unconfirmed, FIN_ONLY);
    expect(finance).toContain('value="resolved"');
    expect(finance).not.toContain('value="dismissed"');
    const ops = await render(unconfirmed, OPS_ONLY);
    expect(ops).not.toContain('value="dismissed"');
    expect(ops).not.toContain('value="resolved"');
    expect(ops).toContain('Finance or an admin resolves this case.');
    expect(ops).not.toContain('Only Zuz ops or finance work cases.');
    expect(await render(ended, OPS_ONLY)).toContain('value="dismissed"');
    expect(await render(unconfirmed, { subject: 'support-1', roles: ['support'] })).toContain('Only Zuz ops or finance work cases.');
  });

  it('the case page shows the hint of its case', async () => {
    held.data = memoryAdminData();
    held.actor = FIN;
    const { default: Page } = await import('../../app/ops/[caseId]/page.tsx');
    for (const c of [unconfirmed, ended]) {
      vi.spyOn(held.data, 'getOpsCase').mockResolvedValueOnce(c);
      const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ caseId: c.id }), searchParams: Promise.resolve({}) }));
      expect(html).toContain(renderToStaticMarkup(createElement('p', { className: 'muted' }, hintOf(c))));
    }
  });

  it('the queue shows each hint its cases have, once', async () => {
    held.data = memoryAdminData();
    held.actor = FIN;
    vi.spyOn(held.data, 'listOpsCases').mockResolvedValueOnce([unconfirmed, { ...unconfirmed, id: 'case-m2' }, { ...ended, id: 'case-e' }]);
    const { default: Page } = await import('../../app/ops/page.tsx');
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
    for (const c of [unconfirmed, ended]) expect(html.split(renderToStaticMarkup(createElement('p', { className: 'muted' }, hintOf(c))))).toHaveLength(2);
  });
});


// T-2213: what a hint tells a person to read in the payload is what the writers in the API put there.
describe('T-2213: the hints and the payloads their writers send', () => {
  const api = (path: string) => readFileSync(new URL(`../../../api/src/${path}`, import.meta.url), 'utf8');
  const of = (kind: OpsCase['kind'], payload: Record<string, unknown> = {}) => hintOf(suspense({ kind, payload }));

  it('a payout message to check: every reason the API writes, the ids it sends, and what to do with "failed" for a paid payout', () => {
    const union = /keepForStaff\(reason: ([^,]+),/.exec(api('payouts/service.ts'))![1]!;
    const reasons = [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
    expect(reasons).toContain('failed_after_settled');
    const hint = of('payout_webhook_unmatched');
    for (const reason of reasons) expect(hint).toContain(`${reason}:`);
    for (const field of ['transferId', 'payoutId', 'eventId']) expect(hint).toContain(field);
    expect(hint).toContain('failed_after_settled: it says failed for a payout already paid');
    expect(hint).toContain('The payout stays paid and nothing is returned by itself');
    expect(hint).toContain('ask the bank whether the money reached the payee or came back');
    expect(hint).toContain('if it came back, agree the correction with finance and keep the case open until it is made');
    expect(hint).toContain('Resolving moves no money');
  });

  it('a payout with an unknown outcome: the bank is asked by the reference in the payload when there is one, else by the key', () => {
    expect(api('payouts/service.ts')).toContain('...(reference ? { reference } : {})');
    expect(of('payout_outcome_unknown')).toContain("ask the bank by the reference in the payload when there is one, and else by the payout's key");
    expect(of('payout_outcome_unknown')).toContain('transferId');
  });

  it('a payout ended by hand that the bank answers otherwise: the case is escalated and kept open, whatever the payout reads', () => {
    expect(api('payouts/service.ts')).toContain('byHand: { outcome: hand.outcome, approvalId: hand.id }');
    const hint = of('payout_outcome_unknown');
    expect(hint).toContain('With byHand in the payload, the payout was ended by hand and the bank now answers otherwise');
    expect(hint).toContain("do not close the case on the payout's status; escalate to finance and the engineer and keep it open");
    expect(hint).toContain('Otherwise keep the case open until the payout reads settled, failed or cancelled');
  });

  it('a subscription with no membership: the hint of each writer names the ids that writer sends', () => {
    const writers = [...api('billing/memberships.ts').matchAll(/kind: ORPHAN_SUBSCRIPTION_CASE,.*?payload: \{([^}]*)\}/g)].map((m) => m[1]!.split(',').map((p) => p.split(':')[0]!.trim()));
    expect(writers.map((keys) => keys.filter((k) => k.endsWith('Id')))).toEqual([
      ['membershipId', 'memberPartyId', 'funderPartyId'],
      ['memberPartyId', 'subscriptionId'],
    ]);
    const [unconfirmed, ended] = writers;
    const unconfirmedHint = of('membership_orphan_subscription', { reason: 'REQUEST_UNCONFIRMED' });
    for (const id of unconfirmed!.filter((k) => k.endsWith('Id'))) expect(unconfirmedHint).toContain(id);
    const endedHint = of('membership_orphan_subscription', { reason: 'PROVIDER_UNAVAILABLE' });
    for (const id of ended!.filter((k) => k.endsWith('Id'))) expect(endedHint).toContain(id);
    expect(endedHint).toContain('(subscriptionId); the payload also names the member (memberPartyId)');
  });
});

describe('T-2221 (TST-BIL-002, TST-ADM-005): the answers to the resolution of an unanswered membership request', () => {
  const orphan = (reason: string) => suspense({ id: 'case-m', kind: 'membership_orphan_subscription', payload: { membershipId: 'm-1', memberPartyId: 'p-1', funderPartyId: 'p-2', reason } });
  const unconfirmed = orphan('REQUEST_UNCONFIRMED');
  const STILL_OPEN = 'The case is still open and nothing changed. It can only be resolved, not dismissed.';
  const GENERAL = 'Something went wrong. Nothing changed; try again.';
  beforeEach(() => {
    held.data = memoryAdminData();
    held.actor = FIN;
  });
  const pageWords = async (c: OpsCase, searchParams: Record<string, string>) => {
    vi.spyOn(held.data, 'getOpsCase').mockResolvedValue(c);
    const { default: Page } = await import('../../app/ops/[caseId]/page.tsx');
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ caseId: c.id }), searchParams: Promise.resolve(searchParams) }));
    return /<p class="tag red" role="alert">([^<]*)<\/p>/.exec(html)?.[1]?.replaceAll('&#x27;', "'");
  };
  /** The action is refused with `refusal`: the query of the redirect, and the words the page then shows. */
  const refused = async (c: OpsCase, fields: Record<string, string>, refusal: AdminDataError) => {
    vi.spyOn(held.data, 'getOpsCase').mockResolvedValue(c);
    vi.spyOn(held.data, 'decideOpsCase').mockRejectedValue(refusal);
    vi.spyOn(held.data, 'recordDeposit').mockRejectedValue(refusal);
    const { POST } = await import('../../app/ops/[caseId]/actions/route.ts');
    const r = await POST(new Request('https://admin.example/x', { method: 'POST', body: new URLSearchParams(fields) }), { params: Promise.resolve({ caseId: c.id }) });
    const query = Object.fromEntries(new URL(r.headers.get('location')!, 'https://admin.example').searchParams);
    return { query, words: await pageWords(c, query) };
  };
  const resolve = { action: 'decide', decision: 'resolved', note: 'Checked at the provider', version: 'a1'.repeat(16) };
  const dismiss = { ...resolve, decision: 'dismissed' };
  const unavailable = () => new AdminDataError('UNAVAILABLE', 'x');
  const forbidden = () => new AdminDataError('FORBIDDEN', 'x');

  it.each([
    ['request_settling', 'A call to the billing provider for this request may still be on its way. Resolve it again a little later.'],
    ['unaccounted_subscription', 'The billing provider holds a live subscription of this customer that carries no requestKey in its metadata and that no membership accounts for. Look up the customer of the payer (funderPartyId) there, end only what should not be there among those with no requestKey, then resolve again. A subscription that carries a requestKey may belong to this request or to another open one: do not end it for lacking a membership.'],
    ['more_than_one_subscription', 'The billing provider holds more than one live subscription for this request: they carry the same requestKey in their metadata. Look up the customer of the payer (funderPartyId) there, end only the ones of these that should not be there, then resolve again. A subscription with another requestKey may belong to another open request: do not end it for lacking a membership.'],
  ])('%s has words of its own', async (reason, words) => {
    const answer = await refused(unconfirmed, resolve, new AdminDataError('CONFLICT', 'x', reason));
    expect(answer).toEqual({ query: { error: reason }, words: `${words} ${STILL_OPEN}` });
  });

  it('a refused dismissal says the case is only resolved (T-2259)', async () => {
    const answer = await refused(unconfirmed, dismiss, new AdminDataError('CONFLICT', 'x', 'request_resolve_only'));
    expect(answer).toEqual({ query: { error: 'request_resolve_only' }, words: STILL_OPEN });
  });

  it('a 503 says the billing provider could not be read, and a 403 who resolves the case', async () => {
    expect((await refused(unconfirmed, resolve, unavailable())).words).toBe(`The billing provider could not be read. Try again. ${STILL_OPEN}`);
    expect((await refused(unconfirmed, resolve, forbidden())).words).toBe(`Finance or an admin resolves this case. ${STILL_OPEN}`);
  });

  it('the same 503 and 403 keep their words on another kind of case, on a dismissal and on recording a deposit', async () => {
    for (const refusal of [unavailable(), forbidden()]) {
      const words = errorWords(refusal.code);
      expect(words).not.toBe(GENERAL);
      for (const c of [orphan('PROVIDER_UNAVAILABLE'), suspense({ id: 'case-b', kind: 'balance_break' })]) expect((await refused(c, resolve, refusal)).words).toBe(words);
      expect(await refused(unconfirmed, dismiss, refusal)).toEqual({ query: { error: refusal.code }, words });
      const record = { action: 'record', institutionId: 'inst-1', key: 'form-key-1', decision: 'resolved' };
      expect(await refused(suspense(), record, refusal)).toEqual({ query: { error: refusal.code }, words });
    }
  });

  it('the words of a refused resolution are for this case while it is open: any other case shows the general words of the answer', async () => {
    const answers = [
      ['request_settling', 'CONFLICT'],
      ['unaccounted_subscription', 'CONFLICT'],
      ['more_than_one_subscription', 'CONFLICT'],
      ['request_resolve_only', 'CONFLICT'],
      ['resolve_UNAVAILABLE', 'UNAVAILABLE'],
      ['resolve_FORBIDDEN', 'FORBIDDEN'],
    ] as const;
    const others = [orphan('PROVIDER_UNAVAILABLE'), suspense({ id: 'case-b', kind: 'balance_break' }), { ...unconfirmed, status: 'resolved' as const }, { ...unconfirmed, status: 'dismissed' as const }];
    for (const [code, general] of answers) {
      for (const c of others) expect(await pageWords(c, { error: code }), `${code} on ${c.kind}, ${c.status}`).toBe(errorWords(general));
      for (const status of ['open', 'investigating'] as const) expect(await pageWords({ ...unconfirmed, status }, { error: code }), `${code}, ${status}`).toContain(STILL_OPEN);
    }
  });

  it('a conflict with another field keeps its words, and a made-up code in the address shows the general ones', async () => {
    for (const field of [undefined, 'rate', 'made_up']) {
      expect(await refused(unconfirmed, resolve, new AdminDataError('CONFLICT', 'x', field))).toEqual({ query: { error: 'CONFLICT' }, words: errorWords('CONFLICT') });
    }
    expect(await pageWords(unconfirmed, { error: 'made_up' })).toBe(GENERAL);
  });
});
