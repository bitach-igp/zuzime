// Simulator host (T-0009): one instance of every simulator, sharing one advanceable clock, bound in a
// ProviderRegistry for both markets in `sim` mode. Control hooks let the panel (and tests) drive
// webhooks, decisions and outages without touching simulator internals from the outside.
import { money } from '@zuz/domain';
import {
  AuthSimulator,
  BillingSimulator,
  CardIssuingSimulator,
  ConciergeSimulator,
  DocumentStoreSimulator,
  EsimSimulator,
  EventsSimulator,
  FederatedIdPSimulator,
  FundingSimulator,
  BankSimulator,
  FxSimulator,
  IlPayInitSimulator,
  InsuranceSimulator,
  InstitutionBankingError,
  InstitutionBankingSimulator,
  KybSimulator,
  KycSimulator,
  MemberAccountSimulator,
  MemberCardSimulator,
  NotifySimulator,
  OrgIdPSimulator,
  PassSimulator,
  PayoutSimulator,
  PORTS,
  ProviderRegistry,
  WalletProvisioningSimulator,
  fixedClock,
  type AdvanceableClock,
  type DocumentStoreErrorCode,
  type Market,
  type PortDescriptor,
} from '@zuz/ports';

export const SIM_PROVIDER = 'simulator';

/**
 * T-1195: the two further FX providers a second-provider setup may name (`FX_PROVIDERS`). Each is a stateful FxSimulator under its
 * own provider name, registered for the `fx` capability but never bound by the host itself: the registry binds them behind an
 * FxRouter only when `fx.secondProvider` is on. `sim` only; `sandbox` and `live` are refused until an adapter exists (art. 6).
 */
export const FX_SECOND_PROVIDERS = ['crowded-ils', 'currencycloud'] as const;
export type FxSecondProvider = (typeof FX_SECOND_PROVIDERS)[number];

export interface Hook {
  /** Short description for the panel. */
  describe: string;
  /** Argument names in order; the panel renders one input per name. */
  args: readonly string[];
  run(...args: string[]): Promise<unknown> | unknown;
}

export interface Fixture {
  trigger: string;
  effect: string;
}

export interface Simulators {
  auth: AuthSimulator;
  'federated-idp': FederatedIdPSimulator;
  'org-idp': OrgIdPSimulator;
  kyc: KycSimulator;
  kyb: KybSimulator;
  billing: BillingSimulator;
  funding: FundingSimulator;
  bank: BankSimulator;
  'institution-banking': InstitutionBankingSimulator;
  'card-issuing': CardIssuingSimulator;
  'wallet-provisioning': WalletProvisioningSimulator;
  fx: FxSimulator;
  payout: PayoutSimulator;
  esim: EsimSimulator;
  'document-store': DocumentStoreSimulator;
  insurance: InsuranceSimulator;
  concierge: ConciergeSimulator;
  notify: NotifySimulator;
  pass: PassSimulator;
  events: EventsSimulator;
  'il-payinit': IlPayInitSimulator;
}

export class SimulatorHost {
  readonly clock: AdvanceableClock;
  readonly registry = new ProviderRegistry();
  readonly simulators: Simulators;
  /** T-1195: the second-provider FX simulators by provider name; registered, bound only by a registry that wires an FxRouter. */
  readonly fxProviders: Record<FxSecondProvider, FxSimulator>;
  readonly startedAt: string;

  constructor(clock: AdvanceableClock = fixedClock() as AdvanceableClock) {
    this.clock = clock;
    this.startedAt = clock.now().toISOString();
    const c = clock;
    this.simulators = {
      auth: new AuthSimulator(c),
      'federated-idp': new FederatedIdPSimulator(),
      'org-idp': new OrgIdPSimulator(c),
      kyc: new KycSimulator(c),
      kyb: new KybSimulator(c),
      billing: new BillingSimulator(c),
      funding: new FundingSimulator(c),
      bank: new BankSimulator(c),
      'institution-banking': new InstitutionBankingSimulator(c),
      'card-issuing': new CardIssuingSimulator(c),
      'wallet-provisioning': new WalletProvisioningSimulator(c),
      fx: new FxSimulator(c),
      payout: new PayoutSimulator(c),
      esim: new EsimSimulator(() => c.now()),
      'document-store': new DocumentStoreSimulator({ now: () => c.now() }),
      insurance: new InsuranceSimulator(c),
      concierge: new ConciergeSimulator(c),
      notify: new NotifySimulator(),
      pass: new PassSimulator(),
      events: new EventsSimulator(c),
      'il-payinit': new IlPayInitSimulator(c),
    };
    this.fxProviders = Object.fromEntries(FX_SECOND_PROVIDERS.map((name) => [name, new FxSimulator(c, { provider: name })])) as Record<FxSecondProvider, FxSimulator>;
    for (const name of FX_SECOND_PROVIDERS) {
      this.registry.register('fx', name, (mode) => {
        if (mode !== 'sim') throw new Error(`FX provider ${name} has no ${mode} adapter yet: sim only`);
        return this.fxProviders[name];
      });
    }
    for (const capability of Object.keys(this.simulators) as (keyof Simulators)[]) {
      this.registry.register(capability, SIM_PROVIDER, () => this.simulators[capability]);
      for (const market of ['US', 'IL'] as Market[]) this.registry.bind({ capability, market, provider: SIM_PROVIDER, mode: 'sim' });
    }
  }

  /**
   * The per-diem bank of the local demo (T-2336): `member-account` and `member-card` in both markets, under the provider name of the
   * simulated `institution-banking`. An institution's home is its account there, so the two read one balance, and the card of an open is
   * the card simulator's too. Only `apps/demo` and tests call this: a host as built binds neither.
   */
  bindPerDiemBank(): void {
    const bank = this.simulators['institution-banking'];
    const cards = new MemberCardSimulator({ clock: this.clock });
    const accounts = new MemberAccountSimulator(this.clock, {
      postHome: (entityRef, kind, minor, memo) => {
        try {
          bank.post(entityRef, kind, money(minor, 'USD'), memo);
          return true;
        } catch (e) {
          if (e instanceof InstitutionBankingError && e.code === 'VALIDATION_FAILED') return false;
          throw e;
        }
      },
      cardMade: (cardRef, ownerRef) => cards.adoptCard(cardRef, ownerRef),
    });
    for (const [capability, simulator] of [['member-account', accounts], ['member-card', cards]] as const) {
      this.registry.register(capability, SIM_PROVIDER, () => simulator);
      for (const market of ['US', 'IL'] as Market[]) this.registry.bind({ capability, market, provider: SIM_PROVIDER, mode: 'sim' });
    }
  }

  /** Every port of the catalogue, with whether this host runs a simulator for it. */
  ports(): (PortDescriptor & { running: boolean })[] {
    return PORTS.map((p) => ({ ...p, running: p.capability in this.simulators }));
  }

  /** Deterministic fixtures documented in each simulator's header, surfaced for the panel. */
  fixtures(capability: keyof Simulators): Fixture[] {
    return FIXTURES[capability] ?? [];
  }

  /** Control hooks per simulator. The panel calls these by name. */
  hooks(capability: keyof Simulators): Record<string, Hook> {
    const s = this.simulators;
    const hooks: Partial<Record<keyof Simulators, Record<string, Hook>>> = {
      billing: {
        failInvoice: { describe: 'Signed invoice.payment_failed webhook for a subscription (drives dunning)', args: ['subscriptionId', 'attempt'], run: (id, attempt) => s.billing.webhookFor(id, 'invoice.payment_failed', Number(attempt || 1)) },
        payInvoice: { describe: 'Signed invoice.paid webhook', args: ['subscriptionId'], run: (id) => s.billing.webhookFor(id, 'invoice.paid') },
      },
      kyc: {
        decide: { describe: 'Settle a KYC session (status: approved | rejected | review)', args: ['sessionId', 'status'], run: (id, status) => s.kyc.decide(id, (status || undefined) as 'approved' | 'rejected' | 'review' | undefined) },
      },
      bank: {
        credit: {
          describe: 'A credit lands on Zuz\'s collection account (rail masav | wire | ach) and the bank\'s signed notification for it',
          args: ['rail', 'minor', 'currency', 'remitterReference'],
          run: (rail, minor, currency, remitter) => s.bank.credit({ rail: (rail || 'masav') as 'masav' | 'wire' | 'ach', amount: money(BigInt(minor || '0'), (currency || 'ILS') as 'ILS' | 'USD'), remitterReference: remitter ?? '' }),
        },
      },
      'institution-banking': {
        decide: { describe: "The provider decides an entity's application (by its ent_ fixture: approved | rejected | needs_info)", args: ['entityRef'], run: (ref) => s['institution-banking'].decide(ref) },
        pay: { describe: 'A funder pays a payment page (pay_ fixture by funder name); answers the signed webhook batch', args: ['intentRef'], run: (ref) => s['institution-banking'].pay(ref) },
        settleAch: { describe: 'A pending ACH moves on: sent, then settled or returned (ach_ fixture by counterparty)', args: ['paymentRef'], run: (ref) => s['institution-banking'].settleAch(ref) },
        fundHome: {
          describe: "Money arrives on an approved entity's US account, the home of its per-diem accounts (minor units of USD)",
          args: ['entityRef', 'minor'],
          run: async (ref, minor) => {
            await s['institution-banking'].account(ref!);
            s['institution-banking'].post(ref!, 'credit', money(BigInt(minor!), 'USD'), 'Funding');
            return (await s['institution-banking'].account(ref!)).balance;
          },
        },
        homeBalance: { describe: "What an approved entity's US account holds", args: ['entityRef'], run: async (ref) => (await s['institution-banking'].account(ref)).balance },
        webhook: { describe: 'A signed webhook batch (fixture: wh_bad_sig | wh_dup)', args: ['type', 'objectRef', 'fixture'], run: (type, objectRef, fixture) => s['institution-banking'].webhook([{ type: type || 'application.updated', ...(objectRef ? { objectRef } : {}) }], (fixture || undefined) as 'wh_bad_sig' | 'wh_dup' | undefined) },
      },
      funding: {
        settle: { describe: 'Signed webhook that settles or fails a load', args: ['loadId', 'status'], run: (id, status) => s.funding.webhookFor(id, (status || 'succeeded') as 'succeeded' | 'failed') },
      },
      'card-issuing': {
        authorize: { describe: 'Signed JIT authorisation for a card (amount in minor USD)', args: ['cardId', 'amountMinor', 'mcc'], run: (cardId, amountMinor, mcc) => s['card-issuing'].authorize(cardId, { amount: { minor: BigInt(amountMinor || '0'), currency: 'USD' }, merchant: { name: 'Cofix', mcc: mcc || '5814', country: 'IL' }, channel: 'pos' }) },
      },
      'wallet-provisioning': {
        tokenEvent: { describe: 'Token lifecycle webhook (status: active | suspended | deleted)', args: ['tokenId', 'status'], run: (id, status) => s['wallet-provisioning'].tokenEvent(id, (status || 'deleted') as 'active' | 'suspended' | 'deleted') },
      },
      payout: {
        nextWebhook: { describe: 'Next status webhook for a payout (FAIL payees fail)', args: ['payoutId'], run: (id) => s.payout.nextWebhook(id) },
      },
      esim: {
        setUsage: { describe: 'Push usage (MB) on an ICCID to trigger low-data alerts', args: ['iccid', 'usedMb'], run: (iccid, used) => s.esim.setUsage(iccid, Number(used)) },
        loseNextAnswer: { describe: 'The next eSIM purchase is recorded and answers PROVIDER_UNAVAILABLE with an unknown outcome', args: [], run: () => s.esim.loseNextAnswer() },
      },
      'document-store': {
        fail: { describe: 'Make the next get or put fail (method: get | put, code: NOT_FOUND | CONFLICT | INVALID | TOO_LARGE | PROVIDER_UNAVAILABLE)', args: ['method', 'code'], run: (method, code) => s['document-store'].fail(method === 'get' ? 'get' : 'put', (code || 'PROVIDER_UNAVAILABLE') as DocumentStoreErrorCode) },
        size: { describe: 'How many documents are stored', args: [], run: () => s['document-store'].size() },
        clear: { describe: 'Empty the store', args: [], run: () => s['document-store'].clear() },
      },
      concierge: {
        resolve: { describe: 'Partner replies and resolves a case', args: ['caseId', 'reply'], run: (id, reply) => s.concierge.resolve(id, reply) },
      },
      notify: {
        // What a member would find in their inbox, so the HTTP-only demo seed can follow an invite link (T-0626).
        outbox: { describe: 'Messages sent to one address, newest first (template, data)', args: ['to'], run: (to) => s.notify.sent.filter((m) => m.to === to).reverse().map((m) => ({ messageId: m.messageId, template: m.template, data: m.data })) },
      },
      events: {
        runRetries: { describe: 'Run every due webhook retry', args: [], run: () => s.events.runRetries() },
      },
      'il-payinit': {
        bankCallback: { describe: "The bank's callback after the payer acts", args: ['paymentId'], run: (id) => s['il-payinit'].bankCallback(id) },
      },
    };
    return hooks[capability] ?? {};
  }

  advanceClock(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('advance takes a non-negative number of milliseconds');
    this.clock.advance(ms);
    return this.clock.now().toISOString();
  }
}

const FIXTURES: Partial<Record<keyof Simulators, Fixture[]>> = {
  auth: [
    { trigger: 'phone +15550000001', effect: 'PROVIDER_UNAVAILABLE on startOtp' },
    { trigger: 'any other phone', effect: 'OTP code 246810' },
  ],
  'federated-idp': [
    { trigger: 'code ok:<subject>', effect: 'verified identity' },
    { trigger: 'code ok:<subject>:relay', effect: 'Apple private-relay account' },
    { trigger: 'code outage', effect: 'PROVIDER_UNAVAILABLE' },
  ],
  'org-idp': [
    { trigger: 'org org_outage', effect: 'PROVIDER_UNAVAILABLE' },
    { trigger: 'SCIM bearer scim_<orgId>', effect: 'accepted' },
  ],
  kyc: [
    { trigger: 'partyId ending -reject / -review / -outage', effect: 'rejected / review / PROVIDER_UNAVAILABLE' },
  ],
  kyb: [
    { trigger: 'identifier ending 000 / 111 / 222 / 444 / 999', effect: 'struck off / another registered name / no exempt record / revoked / PROVIDER_UNAVAILABLE' },
    { trigger: 'name containing Sanctioned / Exposed', effect: 'OFAC SDN match / PEP match' },
  ],
  billing: [
    { trigger: 'email @declined.example', effect: 'CARD_DECLINED on subscribe' },
    { trigger: 'email @outage.example', effect: 'PROVIDER_UNAVAILABLE' },
  ],
  bank: [
    { trigger: 'statement for value date 2000-01-01', effect: 'PROVIDER_UNAVAILABLE' },
    { trigger: 'header x-sim-signature other than sim', effect: 'BAD_SIGNATURE' },
  ],
  'institution-banking': [
    { trigger: 'legalName ent_ok / ent_rejected / ent_needs_info; OUTAGE…', effect: 'application approved / rejected / needs_info; PROVIDER_UNAVAILABLE' },
    { trigger: 'platform holder legalName holder_platform_subaccounts / holder_platform_pooled', effect: 'each institution gets its own account number / shares one pooled account (no account to read, send from or book to)' },
    { trigger: 'funder name pay_ok / pay_declined / pay_refunded', effect: 'payment paid / declined / refunded' },
    { trigger: 'counterpartyRef ach_ok / ach_returned / ach_rejected_201', effect: 'settles / returned to the balance / REJECTED (a 201 Rejected)' },
    { trigger: 'webhook fixture wh_bad_sig / wh_dup', effect: 'rejected BAD_SIGNATURE / the first event id twice in one batch' },
  ],
  funding: [
    { trigger: 'paymentMethodId pm_declined / pm_outage', effect: 'DECLINED / PROVIDER_UNAVAILABLE' },
    { trigger: 'method ach', effect: 'on_hold for 3 business days' },
  ],
  'card-issuing': [{ trigger: 'kycSessionId kyc_outage', effect: 'PROVIDER_UNAVAILABLE' }],
  'wallet-provisioning': [{ trigger: 'deviceId dev_outage', effect: 'PROVIDER_UNAVAILABLE' }],
  fx: [
    { trigger: 'from.minor 999999', effect: 'PROVIDER_UNAVAILABLE at convert' },
    { trigger: 'quote older than 30 s', effect: 'QUOTE_EXPIRED' },
  ],
  payout: [{ trigger: 'payee name FAIL / OUTAGE / WRONG NAME', effect: 'failed webhook / PROVIDER_UNAVAILABLE / NAME_MISMATCH' }],
  esim: [{ trigger: 'sku IL-FAIL', effect: 'PROVIDER_UNAVAILABLE' }],
  'document-store': [{ trigger: 'documentId doc_unavailableunavailableunav', effect: 'PROVIDER_UNAVAILABLE on put and get' }],
  insurance: [{ trigger: 'product outage', effect: 'PROVIDER_UNAVAILABLE' }],
  concierge: [{ trigger: 'summary starting OUTAGE', effect: 'PROVIDER_UNAVAILABLE' }],
  notify: [
    { trigger: 'to +15550000001 or outage@example.com', effect: 'PROVIDER_UNAVAILABLE' },
    { trigger: 'to bounce@example.com', effect: 'failed INVALID_RECIPIENT' },
  ],
  pass: [{ trigger: 'memberId m_outage', effect: 'PROVIDER_UNAVAILABLE' }],
  events: [
    { trigger: 'endpoint url containing /fail', effect: '500 on every delivery (retry ladder)' },
    { trigger: 'endpoint url containing /outage', effect: 'PROVIDER_UNAVAILABLE' },
  ],
  'il-payinit': [{ trigger: 'bankCode 000 / reference REJECT…', effect: 'PROVIDER_UNAVAILABLE / rejected' }],
};
