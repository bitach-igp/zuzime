// The worker's job table (T-0022, T-0023, T-0028): every periodic and nightly job, its scope, its cycle or
// Israel time, and the services it runs on. A job that calls a market's providers about rows carrying
// that market is `market`: each market's worker sweeps its own rows, and together they cover every row.
// A job whose work is not split by market (the club rate, monitoring, the balance proof, and tables with
// no market: payment requests, agent intents, plus ledger-only sweeps) is `club`. The cycles
// are each module's own constant, so a job's SLA and its schedule cannot drift apart. `JOB_EXCLUSIONS`
// names every job-like module that is not here and why; jobs.test.ts fails on one that is in neither.
import fs from 'node:fs';
import type { App } from '@zuz/api/app';
import { OutboxPublisher } from '@zuz/api/transfers/outbox';
import { AUTH_EVENT_CYCLE_MS } from '@zuz/api/auth/auth-events';
import { cardIssuingProcessor } from '@zuz/api/cards/settlement';
import type { Database } from '@zuz/api/db';
import { PostgresAllowanceActivities } from '@zuz/api/institutions/allowance/activities';
import { JoinRequestStore } from '@zuz/api/institutions/join/store';
import { US_BANKING_FLAG } from '@zuz/api/institutions/us-banking';
import { SocialTokenRevoker } from '@zuz/api/auth/social';
import { NoticeGate } from '@zuz/api/notify/gate';
import { MemberMails } from '@zuz/api/notify/member-mails';
import { PostgresPreferenceStore } from '@zuz/api/notify/preferences';
import { MemberPreferences } from '@zuz/api/notify/zone';
import { NOTIFY_INTENTS_CYCLE_MS, NotifyIntentsJob } from '@zuz/api/intents/notices';
import { perDiemHome } from '@zuz/api/wallet/per-diem-home';
import { HostedLoadRecon } from '@zuz/api/wallet/load-recon';
import { followRefunds } from '@zuz/api/wallet/refund-follow';
import { RefundRecon } from '@zuz/api/wallet/refund-recon';
import { CROWDED_PROVIDER } from '@zuz/api/webhooks/crowded';
import { FundingError, type BankPort, type BillingPort, type EsimPort, type EventsPort, type FundingPort, type FundingStatementPort, type FederatedIdPPort, type FxPort, type InstitutionBankingPort, type InsurancePort, type KybPort, type Market, type MemberAccountPort, type NotifyPort, NotifyService, type OrgIdPPort, type ProviderRegistry } from '@zuz/ports';
import { guarded, minorToNumber, stdoutMetrics, type Metrics } from '@zuz/domain';
import { z } from 'zod';
import { EsimFulfiller } from './addons/fulfil.ts';
import { EXPIRE_INTENTS_CYCLE_MS, ExpireIntentsJob } from './agent/expire-intents.ts';
import { CardHoldReleaseJob, CYCLE_MS as CARD_HOLD_RELEASE_CYCLE_MS } from './cards/release-holds.ts';
import { CYCLE_MS as TOKEN_EVENTS_CYCLE_MS, TokenEventsJob } from './cards/token-events.ts';
import { BILLING_EVENTS_CYCLE_MS, BillingEventsJob } from './billing/billing-events-job.ts';
import { DunningService } from './billing/dunning.ts';
import { CatalogueSync } from './catalogue/sync.ts';
import { EsimUsagePoller } from './esim/usage.ts';
import { REFRESH_CYCLE_MS, RefreshRatesJob } from './fx/refresh-rates.ts';
import { VOID_STALE_CYCLE_MS, VoidStaleConversionsJob } from './fx/void-stale.ts';
import { ALLOWANCE_PENDING_CYCLE_MS, AllowancePendingJob } from './institutions/allowance-pending-job.ts';
import { DepositReconcileJob } from './institutions/deposit-reconcile.ts';
import { DirectoryDrift, DRIFT_CYCLE_MS } from './institutions/directory-drift.ts';
import { JOIN_EXPIRY_CYCLE_MS, JoinExpiryJob } from './institutions/join-expiry-job.ts';
import { KybRefresh, KybRescreen } from './institutions/kyb-sweeps.ts';
import { SSO_PURGE_CYCLE_MS, SsoMarkerPurgeJob } from './institutions/sso-marker-purge.ts';
import { FOUNDING_ALERT_CYCLE_MS, FoundingAlertJob } from './staff/founding-alert.ts';
import { BalanceProof } from './ledger/balance-proof.ts';
import { PROJECTION_BACKFILL_CYCLE_MS, ProjectionBackfillJob } from './ledger/projection-backfill.ts';
import { PROJECTION_CARD_SWEEP_CYCLE_MS, ProjectionCardSweepJob, type ProjectionCardSweepRun } from './ledger/projection-card-sweep.ts';
import { MonitoringJob } from './monitoring/job.ts';
import { WebhookDelivery } from './notify/webhook-delivery.ts';
import { ProjectionRecon } from './recon/projection-recon.ts';
import { ReconJob } from './recon/recon.ts';
import { FundingStatementSource } from './recon/statement-source.ts';
import { UsBankingRecon } from './recon/us-banking.ts';
import { EXPIRE_INVITES_CYCLE_MS, ExpireInvitesJob } from './p2p/expire-invites.ts';
import { EXPIRE_CYCLE_MS, ExpireRequestsJob } from './p2p/expire-requests.ts';
import { RELEASE_CYCLE_MS as P2P_RELEASE_CYCLE_MS, P2pReleaseHoldsJob } from './p2p/release-holds.ts';
import { SWEEP_CYCLE_MS as SEND_SWEEP_CYCLE_MS, SendWorkflow } from './p2p/send-workflow.ts';
import { SWEEP_CYCLE_MS as PAYOUT_SWEEP_CYCLE_MS, PayoutWorkflow } from './payouts/payout-workflow.ts';
import { cycle, type CycleLog, daily, israelClock, type Job, type RunLog } from './scheduler.ts';
import { AUTO_RELOAD_CYCLE_MS, AutoReloadJob } from './wallet/auto-reload-job.ts';
import { CLOSURE_MEND_CYCLE_MS, ClosureMendJob } from './wallet/closure-mend-job.ts';
import { PER_DIEM_CARD_LINK_CYCLE_MS, PerDiemCardLinkJob } from './wallet/per-diem-card-link-job.ts';
import { PER_DIEM_MOVES_CYCLE_MS, PerDiemMovesJob } from './wallet/per-diem-moves-job.ts';
import { PER_DIEM_NOTICES_CYCLE_MS, PerDiemNoticesJob } from './wallet/per-diem-notices-job.ts';
import { LoadNoticesStep, type NoticeTime } from './wallet/load-notices.ts';
import { SWEEP_CYCLE_MS as LOAD_SWEEP_CYCLE_MS, LoadWorkflow } from './wallet/load-workflow.ts';
import { RELEASE_CYCLE_MS as ACH_RELEASE_CYCLE_MS, ReleaseHoldsJob } from './wallet/release-holds.ts';

/** Webhook replay (RUN-05): re-drives stored events whose processing failed. */
export const WEBHOOK_REPLAY_CYCLE_MS = 60_000;
/** The outbox drain (T-0687): messages reach the event sink within seconds; the claim is `skip locked`, so two workers never share a row. */
export const OUTBOX_PUBLISH_CYCLE_MS = 10_000;
/** Queued notices (T-1852): the first run after the end of quiet hours starts within a minute of it. */
export const NOTICE_RELEASE_CYCLE_MS = 60_000;
/** The most notices one run takes; the next run goes on with the rest. */
export const NOTICE_RELEASE_BATCH = 200;
/** Transaction monitoring looks back over its rule windows each run; hourly keeps alerts same-hour. */
export const MONITORING_CYCLE_MS = 60 * 60_000;
/** eSIM fulfilment (T-1833): a paid order is taken up within seconds. */
export const ADDON_FULFIL_CYCLE_MS = 10_000;
/** eSIM usage: the 20% and 3-day thresholds move slowly; hourly is ahead of either. */
export const ESIM_USAGE_CYCLE_MS = 60 * 60_000;

/** Nightly jobs and their Israel wall-clock times (T-0023). The balance proof runs before reconciliation. The partner
 *  reconciliation (T-0684) reads the funding vendor's statement for yesterday at 05:30, half an hour ahead of REQ-LED-004's 06:00 deadline. The KYB rescreen
 *  and refresh (T-0624) run before the working day, so a payout that morning meets the day's answer. The
 *  deposit reconciliation (T-0618) reads yesterday's bank statement once the bank has closed the day. */
export const NIGHTLY = { 'balance-proof': '02:30', 'catalogue-sync': '03:00', 'kyb-rescreen': '05:00', 'kyb-refresh': '05:15', 'partner-recon': '05:30', 'deposit-reconcile': '06:30', 'us-banking-recon': '03:00', 'directory-report': '04:00', 'hosted-load-recon': '04:30', 'refund-recon': '04:45', 'projection-recon': '03:30' } as const;

/** What the nightly catalogue sync asks the vendors for: `config/catalogue.json`, so nothing is hard-coded. */
export const catalogueConfigSchema = z
  .object({
    esim: z.object({ countries: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1) }).strict(),
    insurance: z.object({ products: z.array(z.object({ vendorSku: z.string().min(1), title: z.string().min(1), days: z.number().int().positive() }).strict()).min(1) }).strict(),
  })
  .strict();
export type CatalogueConfig = z.infer<typeof catalogueConfigSchema>;

export const CATALOGUE_CONFIG = new URL('../../../config/catalogue.json', import.meta.url);

/** Reads and checks the catalogue config; a missing or malformed file throws at boot (constitution art. 6). */
export function loadCatalogueConfig(file: URL | string = CATALOGUE_CONFIG): CatalogueConfig {
  return catalogueConfigSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** `ops.job_run`: one row per nightly job and Israel day, written when the run finishes. */
export function pgRunLog(db: Database): RunLog {
  return {
    ranOn: async (job, day) => (await db.query('select 1 from ops.job_run where job = $1 and run_date = $2', [job, day])).rowCount > 0,
    record: async (job, day, startedAt, finishedAt) => {
      await db.query('insert into ops.job_run (job, run_date, started_at, finished_at) values ($1, $2, $3, $4) on conflict do nothing', [job, day, startedAt, finishedAt]);
    },
  };
}

/** `ops.job_cycle`: one row per cycle job and fixed UTC 6-hour bucket (T-1465), written when a run did its work. Insert-only. */
export function pgCycleLog(db: Database): CycleLog {
  return {
    ran: async (job, bucketStart) => (await db.query('select 1 from ops.job_cycle where job = $1 and bucket_start = $2', [job, bucketStart])).rowCount > 0,
    record: async (job, bucketStart, runAt) => {
      await db.query('insert into ops.job_cycle (job, bucket_start, run_at) values ($1, $2, $3) on conflict do nothing', [job, bucketStart, runAt]);
    },
  };
}

/** The markets whose `funding` is bound to `crowded` now: the only ones whose hosted loads the hosted-load recon reads (T-1476). */
export function crowdedFundingMarkets(registry: ProviderRegistry): Market[] {
  return (['US', 'IL'] as const).filter((m) => registry.bindingFor('funding', m)?.provider === CROWDED_PROVIDER);
}

/**
 * Whether a card-authorization sweep run counts as its bucket's run (T-1465): at least one card was read without error. `unavailable` and `errors`
 * count cards (`unavailable` a card with a failed slice, so a card read in part counts as not read: the bucket is recorded on a surer footing, never
 * on a weaker one; `errors` may carry one more for a failed run record, which also errs toward running again). `{ skipped }` and a zero answer
 * (no binding, no accounts) read nothing. A run where some cards fail still records, so one card with a persistently bad row cannot make every
 * worker re-read the club each tick: that streak is T-1464's staff case.
 */
export function cardSweepRecorded(r: ProjectionCardSweepRun): boolean {
  return !('skipped' in r) && r.accounts - r.unavailable - r.errors > 0;
}

export interface JobDeps {
  app: App;
  db: Database;
  registry: ProviderRegistry;
  market: Market;
  /** The markets whose institutions the jobs that choose institutions cover (`INSTITUTION_MARKETS`, T-2298); `market` alone when left out. */
  institutionMarkets?: readonly Market[];
  clock: () => Date;
  runs: RunLog;
  catalogue: CatalogueConfig;
  /** Where the sweep's gauges go (T-0053); stdout by default. */
  metrics?: Metrics;
  /** STAFF_ALERT_EMAIL (T-1503), from the worker's config. Left out or blank, the founding alert takes its unset path (marks announced, logs, mails nothing). */
  staffAlertEmail?: string | undefined;
  /** The elapsed time and timer of the load notices' limit (T-1783); the process's own by default. */
  loadNoticeTime?: NoticeTime;
}

/** The gauges that need a look at the database (T-0053) are read once a minute. */
export const METRICS_SWEEP_CYCLE_MS = 60_000;

/**
 * Open reconciliation breaks (RUN-03: over $50, or aged over 24 h). Open means an `ops.case` of kind `recon_break` that is `open` or
 * `investigating`; breaks come from two writers, the nightly recon (an `ops.recon_break` row with both amounts) and the US banking
 * recon (a case with the amounts only in its payload: `amount`, or `provider` and `recorded`).
 * `recon.break_oldest_h` is the age in hours of the oldest such case, whatever its currency or source (unit `None`: CloudWatch has no hour unit).
 * `recon.break_open_usd` is the sum, in whole dollars as a number made from bigint minor units with `minorToNumber`, of the USD amount of
 * those cases: |partner - ledger| when both sides are USD (a missing side counts as 0), or the payload's USD amount. A break whose two sides
 * are in different currencies, or in another currency, is left out of the USD figure, never subtracted across currencies. It is a monitoring
 * number, never money: nothing reads it back into the ledger. Both are 0 with none open.
 */
export async function reportReconBreaks(db: Database, metrics: Metrics, now: Date): Promise<{ openUsdMinor: bigint; oldestHours: number }> {
  const r = await db.query<{ usd_minor: string; oldest: string | Date | null }>(
    `with open_case as (select id, opened_at, payload from ops.case where kind = 'recon_break' and status in ('open', 'investigating')),
          amounts as (
            select abs(coalesce(b.partner_minor, 0) - coalesce(b.ledger_minor, 0)) as minor
              from ops.recon_break b join open_case c on c.id = b.case_id
             where coalesce(b.partner_currency, b.ledger_currency) = 'USD' and coalesce(b.ledger_currency, b.partner_currency) = 'USD'
            union all
            select abs((c.payload->'provider'->>'minor')::bigint - (c.payload->'recorded'->>'minor')::bigint)
              from open_case c
             where not exists (select 1 from ops.recon_break b where b.case_id = c.id) and c.payload->'provider'->>'currency' = 'USD' and c.payload->'recorded'->>'currency' = 'USD'
            union all
            select (c.payload->'amount'->>'minor')::bigint
              from open_case c
             where not exists (select 1 from ops.recon_break b where b.case_id = c.id) and c.payload->'amount'->>'currency' = 'USD'
          )
     select (select coalesce(sum(minor), 0)::text from amounts) as usd_minor, (select min(opened_at) from open_case) as oldest`,
  );
  const openUsdMinor = BigInt(r.rows[0]?.usd_minor ?? '0');
  const oldest = r.rows[0]?.oldest;
  const oldestHours = oldest ? Math.max(0, now.getTime() - new Date(oldest).getTime()) / 3_600_000 : 0;
  metrics.reconBreakOpenUsd(minorToNumber(openUsdMinor));
  metrics.reconBreakOldestHours(oldestHours);
  return { openUsdMinor, oldestHours };
}

/** US funding (T-0653): approved requests not yet sent are sent, and sent ones the bank has not finished are asked about. */
const US_FUNDING_SWEEP_CYCLE_MS = 5 * 60_000;

export function buildJobs({ app, db, registry, market, institutionMarkets = [market], clock, runs, catalogue, metrics: injected, staffAlertEmail, loadNoticeTime }: JobDeps): Job[] {
  const s = app.services;
  const metrics = guarded(injected ?? stdoutMetrics);
  // The load and per-diem notices keep the quiet hours of the zone in force for the member (T-2010).
  const preferences = new MemberPreferences(new PostgresPreferenceStore(db), s.identity);
  const tokenEvents = new TokenEventsJob(s.inbound, cardIssuingProcessor({ provisioning: s.provisioning, settlement: s.settlement }), clock);
  // Billing events (T-0795): stored Stripe deliveries feed DunningService. Idle unless `billing.stripe` is on and billing is bound to a real vendor
  // (read on every run); the notice goes to the funder through the gate (T-1854).
  const dunning = new DunningService(db, s.memberships, registry.resolve<BillingPort>('billing', market), s.noticeGate, market);
  const billingEvents = new BillingEventsJob(s.inbound, dunning, async () => {
    const mode = registry.bindingFor('billing', market)?.mode;
    return mode !== undefined && mode !== 'sim' && (await s.flags.isOn('billing.stripe'));
  }, clock);
  const cardHolds = new CardHoldReleaseJob(s.settlement, clock);
  const loads = new LoadWorkflow(s.loads, registry.resolve<FundingPort>('funding', market), clock);
  // Load notices (T-1783): run by `load-sweep` after its money sweep. The `notify` binding is read, and a NEW NotifyService built (as for the per-diem notices:
  // its deferred list is dropped with the run), only when a sweep runs with `wallet.enabled` on.
  const loadNotices = new LoadNoticesStep({
    db,
    flags: s.flags,
    market,
    identity: s.identity,
    notify: () => (registry.bindingFor('notify', market) ? new NotifyService(registry.resolve<NotifyPort>('notify', market), preferences, clock) : undefined),
    metrics,
    ...(loadNoticeTime ? { time: loadNoticeTime } : {}),
  });
  const sends = new SendWorkflow(s.p2p, clock);
  const payouts = new PayoutWorkflow(s.payouts, clock);
  const p2pHolds = new P2pReleaseHoldsJob(s.p2p, s.transfers, clock);
  const voidStale = new VoidStaleConversionsJob(s.fx, clock);
  const rates = new RefreshRatesJob(registry.resolve<FxPort>('fx', market), s.rates, clock);
  const achHolds = new ReleaseHoldsJob(s.transfers, s.loads, clock);
  const requests = new ExpireRequestsJob(s.requests, clock);
  const inviteExpiry = new ExpireInvitesJob(s.recipientInvites, s.requestLinks, clock);
  const joinExpiry = new JoinExpiryJob(new JoinRequestStore(db, s.pii), clock);
  const autoReload = new AutoReloadJob(s.autoReload, clock);
  const intents = new ExpireIntentsJob(s.intents, clock);
  // Proposal notices (T-1872): one notice per member for the assistant proposals waiting on them, inside per-member limits.
  // In quiet hours a push goes at once; an SMS waits for the end of them, and so does a member whose attempt failed.
  const intentNotices = new NotifyIntentsJob({ db, flags: s.flags, identity: s.identity, port: () => (registry.bindingFor('notify', market) ? registry.resolve<NotifyPort>('notify', market) : undefined), clock });
  // Queued notices (T-1852): what `NoticeGate` stored for the end of quiet hours, and a text the provider did not take the first time. A stored notice carries no market, so the job is the club's: any worker releases
  // any notice, through its own market's `notify` binding, read when the run starts. A notice that fails stays queued and is counted; a run that cannot read the
  // queue throws. The gate starts no notice after a minute, so with a slow provider a run ends then, after the send it is in.
  const releaseNotices = async () => {
    const gate = new NoticeGate({ db, identity: s.identity, port: registry.resolve<NotifyPort>('notify', market), optOuts: s.phoneOptOuts, emails: s.fundingDetails, clock });
    const report = { sent: 0, dropped: 0, moved: 0, failed: 0, purged: 0 };
    // Each notice as it ends, so a run that stops part way has its lines and counts.
    await gate.release(clock(), NOTICE_RELEASE_BATCH, ({ id, template, outcome, undelivered }) => {
      report[outcome] += 1;
      if (outcome === 'failed' || undelivered) metrics.put({ 'notice.failed': 1 });
      // The id, the template and the outcome only: never the party, an address or the data.
      console.log(JSON.stringify({ level: 'info', event: 'notice_released', noticeId: id, template, outcome }));
    });
    // Then the finished notices that are past their 90 days (T-2175), a batch a run.
    report.purged = await gate.purge(clock());
    return report;
  };
  // Founding-code alert (T-1503): one mail to STAFF_ALERT_EMAIL per founding invite the bootstrap issued, then `announced_at`.
  const foundingAlert = new FoundingAlertJob({ db, notify: registry.resolve<NotifyPort>('notify', market), alertTo: () => staffAlertEmail?.trim() || undefined, clock });
  const monitoring = new MonitoringJob(db, s.flags, clock);
  // One eSIM binding per market; the alert goes to the member through the gate (T-1854).
  const esim = new EsimUsagePoller(db, () => registry.resolve<EsimPort>('esim', market), s.noticeGate, market);
  // Per-diem notices (T-1224): the `member-account` binding and its provider name are read when the run starts, and only with `wallet.perDiem` on.
  const perDiemNotices = new PerDiemNoticesJob({
    db,
    flags: s.flags,
    port: () => (registry.bindingFor('member-account', market) ? registry.resolve<MemberAccountPort>('member-account', market) : undefined),
    provider: () => registry.bindingFor('member-account', market)?.provider ?? '',
    identity: s.identity,
    // A NEW NotifyService per run, built only after the flag check: its deferred list (SMS held for quiet hours, phone included, never flushed)
    // is dropped with the run instead of growing for the life of the process. No `notify` binding means no notice and no throw.
    // T-1647: it also carries the port's `getDelivery`, for the receipt of a push the channel accepted as `queued`.
    notify: () => {
      if (!registry.bindingFor('notify', market)) return undefined;
      const port = registry.resolve<NotifyPort>('notify', market);
      const service = new NotifyService(port, preferences, clock);
      return { send: (partyId, n, key) => service.send(partyId, n, key), getDelivery: (id) => port.getDelivery(id) };
    },
    clock,
  });
  // The two emails to a member (T-2098), run by the same job after the per-diem notices, whatever they did; the first error is rethrown once both are done.
  // Behind `notify.memberMail`. Its counts are in the answer when it took up a row.
  const memberMails = new MemberMails({ db, flags: s.flags, market, markets: institutionMarkets, provider: (m) => registry.bindingFor('member-account', m)?.provider, noticeGate: s.noticeGate });
  const noticesAndMails = async () => {
    const [notices] = await Promise.allSettled([perDiemNotices.run()]);
    const [mails] = await Promise.allSettled([memberMails.sweep(clock())]);
    if (notices.status === 'rejected') throw notices.reason;
    if (mails.status === 'rejected') throw mails.reason;
    return { ...notices.value, ...(mails.value.opened + mails.value.receipts > 0 ? { mails: mails.value } : {}) };
  };
  // Allowance clean-up (T-1294): the orphan-leg sweep then the pending-payment resume, hosted together. The binding and its provider name are read when
  // the run starts, and only with `wallet.perDiem` on. `recordPayment` is rail-independent, so the activities need no rail options here.
  const allowancePending = new AllowancePendingJob({
    db,
    flags: s.flags,
    port: () => (registry.bindingFor('member-account', market) ? registry.resolve<MemberAccountPort>('member-account', market) : undefined),
    provider: () => registry.bindingFor('member-account', market)?.provider ?? '',
    transfers: s.transfers,
    homeOf: (institutionId, client) => perDiemHome({ banking: s.usBanking, kyb: s.kybGate, provider: registry.bindingFor('member-account', market)?.provider ?? 'none' })(institutionId, client),
    payments: new PostgresAllowanceActivities(db, s.ledger, s.accounts, s.approvals, s.transfers, s.institutionCredit, clock),
    clock,
  });
  // Per-diem move resume (T-1323): keyed on the `member-account` binding, NOT on a flag (T-1163 RESUME FIRST: a started move is finished with the flags off).
  // The binding and its provider name are read when the run starts; no binding means no move is driven. The send sweep (T-1926) and the senders' notices (T-1901) run after it either way.
  const perDiemMoves = new PerDiemMovesJob({
    db,
    flags: s.flags,
    port: () => (registry.bindingFor('member-account', market) ? registry.resolve<MemberAccountPort>('member-account', market) : undefined),
    provider: () => registry.bindingFor('member-account', market)?.provider ?? '',
    transfers: s.transfers,
    homeOf: (institutionId, client) => perDiemHome({ banking: s.usBanking, kyb: s.kybGate, provider: registry.bindingFor('member-account', market)?.provider ?? 'none' })(institutionId, client),
    limits: s.p2pLimits,
    sends: s.perDiemSends,
    noticeGate: s.noticeGate,
    identity: s.identity,
    clock,
  });
  // Per-diem cards listed only after the open (T-2319): each market's `member-account` binding is read when the run starts, and only with `wallet.perDiem` on.
  const perDiemCardLink = new PerDiemCardLinkJob({
    db,
    flags: s.flags,
    markets: institutionMarkets,
    bindingFor: (m) => {
      const b = registry.bindingFor('member-account', m);
      return b ? { port: registry.resolve<MemberAccountPort>('member-account', m), provider: b.provider } : undefined;
    },
    clock,
  });
  // Card authorizations (T-1459): the last 31 days of each per-diem card re-listed, so a capture or cancel days after the authorization is recorded. The `member-card`
  // binding and its provider name are read when the run starts, and only with `ledger.projection` and `ledger.projection.cardAuthorizations` on.
  // Club scope (T-1463): the sweep covers every projection account, not one market's rows, so the club lock keeps two runs from going at once (never two at once across the club). It does not make it run once per cycle: each worker keeps its own timer, so the job registers through `cycle()` below (T-1465).
  const projectionCardSweep = new ProjectionCardSweepJob({
    db,
    flags: s.flags,
    // Each account is read through its own market's binding (T-1466), not this worker's: the registry binds both markets in one process.
    bindingFor: (m) => {
      const b = registry.bindingFor('member-card', m);
      return b ? { port: registry.resolve<unknown>('member-card', m), provider: b.provider } : undefined;
    },
    clock,
  });
  // Projection backfill (T-1440): the `member-account` and `institution-banking` bindings are read when the run starts, and only with `ledger.projection` and `wallet.perDiem` on.
  // A `market` job: each worker lists the accounts of its own market, which are those of the institutions it covers, through each institution's market's bindings.
  const projectionBackfill = new ProjectionBackfillJob({
    db,
    flags: s.flags,
    market,
    markets: institutionMarkets,
    port: (m) => (registry.bindingFor('member-account', m) ? registry.resolve<MemberAccountPort>('member-account', m) : undefined),
    provider: (m) => registry.bindingFor('member-account', m)?.provider ?? '',
    banking: (m) => (registry.bindingFor('institution-banking', m) ? registry.resolve<InstitutionBankingPort>('institution-banking', m) : undefined),
    homeOf: (institutionId, m) => perDiemHome({ banking: s.usBanking, kyb: s.kybGate, provider: registry.bindingFor('member-account', m)?.provider ?? 'none' })(institutionId),
    clock,
  });
  // Projection reconciliation (T-1443): nightly at 03:30 Israel time, before the 06:00 deadline; it re-lists the day, then compares. Same bindings as the backfill, read when the run starts.
  const projectionRecon = new ProjectionRecon({
    db,
    flags: s.flags,
    market,
    port: () => (registry.bindingFor('member-account', market) ? registry.resolve<MemberAccountPort>('member-account', market) : undefined),
    provider: () => registry.bindingFor('member-account', market)?.provider ?? '',
    banking: () => (registry.bindingFor('institution-banking', market) ? registry.resolve<InstitutionBankingPort>('institution-banking', market) : undefined),
  });
  // The only sink today is the outbound-events service (T-0803); it ignores messages that are not institution events and
  // sends the rest through the events port (the simulator in tests), so the drain is harmless where no endpoint exists.
  const outbox = new OutboxPublisher(db, s.outbound);
  const webhookDelivery = new WebhookDelivery({ port: registry.resolve<EventsPort>('events', market), flags: s.flags, metrics, clock });
  const proof = new BalanceProof(db);
  const sync = new CatalogueSync(db, clock);
  // Directory drift (T-0791): resolved when it runs; a market with no `org-idp` binding, or `auth.orgSso` off, does nothing.
  const drift = new DirectoryDrift({ db, audit: s.audit, flags: s.flags, port: () => (registry.bindingFor('org-idp', market) ? registry.resolve<OrgIdPPort>('org-idp', market) : undefined), deprovision: s.deprovision, metrics, clock });
  // Expired SSO markers (T-1125) and help-message markers past 12 months (T-2131): a table sweep, no provider and no flag.
  const ssoPurge = new SsoMarkerPurgeJob(db, clock);
  const socialRevoker = new SocialTokenRevoker({ db, links: s.socialLinks, port: () => registry.resolve<FederatedIdPPort>('federated-idp', market) });
  // Closure steps owed (T-1350): the same revoker, erasure, audit, identity, tokens and approvals the closure service runs with, from the app's own services.
  const closureMend = new ClosureMendJob({ db, audit: s.audit, identity: s.identity, tokens: s.tokens, approvals: s.approvals, revoker: socialRevoker, erasure: s.erasure, flags: s.flags }, clock);
  // The same job sweeps the Apple tokens that wait for their revoke (T-2169), whether the sign-in flag is on or not. Each part runs whatever
  // the other did; the first error is rethrown once both are done.
  const closureAndSocial = async () => {
    const [mend] = await Promise.allSettled([closureMend.run()]);
    const [social] = await Promise.allSettled([socialRevoker.sweep(clock())]);
    if (mend.status === 'rejected') throw mend.reason;
    if (social.status === 'rejected') throw social.reason;
    // The errors of both at the top level, where the scheduler's log line takes its counts from.
    return { ...mend.value, social: social.value, errors: mend.value.errors + social.value.errors };
  };
  const providerOf = (capability: string, m: Market = market): string => registry.bindingFor(capability, m)?.provider ?? 'simulator';
  // eSIM fulfilment (T-1832): this market's paid orders, through its own `esim` binding, read when the run starts. Buying follows the API's flags; refunds and cases run whatever they say.
  const addonFulfil = () => new EsimFulfiller(db, s.orders, { provider: providerOf('esim'), port: registry.resolve<EsimPort>('esim', market) }, s.flags, market).run(clock());
  // Resolved here for each market covered, so an unbound one stops the worker at start.
  const kyb = new Map(institutionMarkets.map((m) => [m, { port: registry.resolve<KybPort>('kyb', m), provider: providerOf('kyb', m) }]));
  const rescreen = new KybRescreen(db, s.institutionKyb, s.flags, (m) => kyb.get(m)!, institutionMarkets, clock);
  const refresh = new KybRefresh(s.institutionKyb, clock);
  // Resolved when it runs: a market with no bank bound yet (ADR-006) keeps the feed off and never asks.
  const depositRecon = new DepositReconcileJob(s.deposits, () => registry.resolve<BankPort>('bank', market), providerOf('bank'));
  // The US accounts' payments and transactions for yesterday against our records (T-0654); resolved when it runs.
  const usRecon = new UsBankingRecon(db, s.flags, s.usCollections, (m) => registry.resolve<InstitutionBankingPort>('institution-banking', m), market, institutionMarkets, () => crowdedFundingMarkets(registry), clock);
  // Each Crowded hosted load changed in the last 120 days (owner decision F3) read once and compared with our records (T-1470, REQ-LED-004); only where the funding binding is `crowded`. The port is resolved when it runs.
  const hostedRecon = new HostedLoadRecon({ db, loads: s.loads, transfers: s.transfers, port: () => registry.resolve<FundingPort>('funding', market), provider: providerOf('funding'), market, clock });
  // The funding vendor's statement for yesterday against our ledger (T-0684, REQ-LED-004). The port and its provider name are
  // resolved when it runs (the provider is the key space of ops.external_ref, as in the load and closure services); a funding
  // port with no statement listing fails the run, so it is logged and retried rather than reconciling nothing.
  const fundingStatement = (): FundingStatementPort => {
    const port = registry.resolve<FundingPort & Partial<FundingStatementPort>>('funding', market);
    if (typeof port.listSettled !== 'function') throw new FundingError('VALIDATION_FAILED', 'The funding port lists no statement');
    return { listSettled: (input) => port.listSettled!(input) };
  };
  const partnerRecon = async (now: Date): Promise<unknown> => {
    const today = israelClock(now).day;
    // Stands down, recorded, where `funding` is bound to crowded (T-1483): the hosted-load recon reads every Crowded load there, and
    // `us-banking-recon` reads the vendor's payments back to the ledger (a Crowded statement listing would re-read the same payments under a
    // second key space). That vendor-to-ledger side runs only with `institutions.usBankingRecon` (or `institutions.usBanking`) on (T-1453 gate 9, T-1520). The test is the binding, not
    // the missing method, so a non-Crowded port with no listing still throws below. Read on every run, never at build.
    if (crowdedFundingMarkets(registry).includes(market)) return { runDate: today, skipped: 'crowded_hosted_recon' };
    const provider = providerOf('funding');
    const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const report = await new ReconJob(db, new FundingStatementSource({ provider, port: fundingStatement() }), clock).run(provider, today, yesterday);
    // Counts only: the breaks themselves are the cases (and their amounts), not the log line.
    return { runDate: report.runDate, statementDate: report.statementDate, matched: report.matched, breaks: report.breaks.length, withinDeadline: report.withinDeadline };
  };
  // A market job's nightly run is recorded per market, so the US sync is not skipped because IL ran.
  const marketRuns: RunLog = {
    ranOn: (job, day) => runs.ranOn(`${market}:${job}`, day),
    record: (job, day, startedAt, finishedAt) => runs.record(`${market}:${job}`, day, startedAt, finishedAt),
  };

  // The allowance pass, then the fee payments that stopped part way (T-2104), under one job. Each runs whatever the other did; the first error is
  // rethrown once both are done. The fee pass moves no money and reads no flag. Its counts are in the answer when it took up a row.
  const allowanceAndFees = async () => {
    const [allowance] = await Promise.allSettled([allowancePending.run()]);
    const [fees] = await Promise.allSettled([s.collections.finishStopped(clock())]);
    if (allowance.status === 'rejected') throw allowance.reason;
    if (fees.status === 'rejected') throw fees.reason;
    const { paid, stopped, errors } = fees.value;
    // Their number at the top level too, where the scheduler's log line takes its counts from; each class stays in `fees.errors`.
    const feeErrors = Object.values(errors).reduce((sum, n) => sum + n, 0);
    return { ...allowance.value, ...(paid + stopped + feeErrors > 0 ? { fees: fees.value } : {}), ...(feeErrors > 0 ? { feeErrors } : {}) };
  };

  return [
    // The periodic gauges the runbooks alert on (T-0053): webhook lag and stuck transfers per market, reconciliation breaks for the club.
    { name: 'metrics-market', scope: 'market', everyMs: METRICS_SWEEP_CYCLE_MS, run: async () => ({ lagMs: await s.inbound.reportLag(clock()), stuck: (await s.transfers.reportStuck(clock())).length }) },
    { name: 'metrics-recon', scope: 'club', everyMs: METRICS_SWEEP_CYCLE_MS, run: () => reportReconBreaks(db, metrics, clock()) },
    { name: 'card-token-events', scope: 'market', everyMs: TOKEN_EVENTS_CYCLE_MS, run: () => tokenEvents.run() },
    // The membership requests no answer reached first (T-2025), whatever the events gate says, so their subscriptions are linked when the events are applied.
    { name: 'billing-events', scope: 'market', everyMs: BILLING_EVENTS_CYCLE_MS, run: async () => { const requests = await s.memberships.finishUnfinished(clock()); return { ...(await billingEvents.run()), requests }; } },
    // The publish first: the delivery step starts only after it answered and never throws (T-1826).
    { name: 'outbox-publish', scope: 'club', everyMs: OUTBOX_PUBLISH_CYCLE_MS, run: async () => ({ ...(await outbox.publishBatch()), ...(await webhookDelivery.run()) }) },
    // New-device and passkey-added alerts from the durable auth-event outbox (T-1127); counts and error classes only.
    { name: 'auth-event-deliver', scope: 'club', everyMs: AUTH_EVENT_CYCLE_MS, run: () => s.authEventDelivery.run() },
    // The money sweep first: the loads, then the refunds of loads that stopped part way (T-2014). The notice step starts only after both answered, never
    // throws and answers within its own limit (T-1783).
    {
      name: 'load-sweep',
      scope: 'market',
      everyMs: LOAD_SWEEP_CYCLE_MS,
      run: async () => {
        const report = await loads.sweep();
        const followed = await followRefunds({ ...s.loads.closedRefundDeps, port: registry.resolve<FundingPort>('funding', market), closure: s.closure }, clock());
        const notices = await loadNotices.run(clock());
        // Their numbers at the top level, where the scheduler's log line takes its counts from; each code stays in `followed.errors`.
        return { ...report, followed, ...(followed.errors.length ? { followErrors: followed.errors.length } : {}), notices, ...('sent' in notices ? { noticesSent: notices.sent, noticesFailed: notices.failed } : {}) };
      },
    },
    { name: 'send-sweep', scope: 'club', everyMs: SEND_SWEEP_CYCLE_MS, run: () => sends.sweep() },
    { name: 'payout-sweep', scope: 'market', everyMs: PAYOUT_SWEEP_CYCLE_MS, run: () => payouts.sweep() },
    { name: 'p2p-release-holds', scope: 'market', everyMs: P2P_RELEASE_CYCLE_MS, run: () => p2pHolds.run() },
    { name: 'fx-void-stale', scope: 'club', everyMs: VOID_STALE_CYCLE_MS, run: () => voidStale.run() },
    { name: 'webhook-replay', scope: 'market', everyMs: WEBHOOK_REPLAY_CYCLE_MS, run: () => s.webhooks.replay({ now: clock() }) },
    { name: 'fx-refresh-rates', scope: 'club', everyMs: REFRESH_CYCLE_MS, run: () => rates.run() },
    { name: 'ach-release-holds', scope: 'market', everyMs: ACH_RELEASE_CYCLE_MS, run: () => achHolds.run() },
    // Stays on `institutions.usBanking` alone: the recon-only flag `institutions.usBankingRecon` must never start the sweep (T-1520).
    { name: 'us-funding-sweep', scope: 'market', everyMs: US_FUNDING_SWEEP_CYCLE_MS, run: async () => ((await s.flags.isOn(US_BANKING_FLAG)) ? s.usFunding.sweep(institutionMarkets, clock()) : { sent: 0, polled: 0, errors: 0, blocked: 0, errorClasses: [] }) },
    { name: 'p2p-expire-requests', scope: 'club', everyMs: EXPIRE_CYCLE_MS, run: () => requests.run() },
    { name: 'p2p-expire-invites', scope: 'club', everyMs: EXPIRE_INVITES_CYCLE_MS, run: () => inviteExpiry.run() },
    { name: 'join-expire-requests', scope: 'club', everyMs: JOIN_EXPIRY_CYCLE_MS, run: () => joinExpiry.run() },
    { name: 'auto-reload', scope: 'market', everyMs: AUTO_RELOAD_CYCLE_MS, run: () => autoReload.run() },
    { name: 'agent-expire-intents', scope: 'club', everyMs: EXPIRE_INTENTS_CYCLE_MS, run: () => intents.run() },
    { name: 'agent-notify-intents', scope: 'club', everyMs: NOTIFY_INTENTS_CYCLE_MS, run: () => intentNotices.run() },
    { name: 'notice-release', scope: 'club', everyMs: NOTICE_RELEASE_CYCLE_MS, run: releaseNotices },
    { name: 'monitoring', scope: 'club', everyMs: MONITORING_CYCLE_MS, run: () => monitoring.run() },
    { name: 'card-release-holds', scope: 'club', everyMs: CARD_HOLD_RELEASE_CYCLE_MS, run: () => cardHolds.run() },
    { name: 'directory-drift', scope: 'market', everyMs: DRIFT_CYCLE_MS, run: () => drift.run() },
    { name: 'founding-alert', scope: 'club', everyMs: FOUNDING_ALERT_CYCLE_MS, run: () => foundingAlert.run() },
    { name: 'sso-marker-purge', scope: 'club', everyMs: SSO_PURGE_CYCLE_MS, run: () => ssoPurge.run() },
    { name: 'closure-mend', scope: 'club', everyMs: CLOSURE_MEND_CYCLE_MS, run: closureAndSocial },
    { name: 'per-diem-notices', scope: 'market', everyMs: PER_DIEM_NOTICES_CYCLE_MS, run: noticesAndMails },
    { name: 'allowance-pending', scope: 'market', everyMs: ALLOWANCE_PENDING_CYCLE_MS, run: allowanceAndFees },
    { name: 'per-diem-moves', scope: 'market', everyMs: PER_DIEM_MOVES_CYCLE_MS, run: () => perDiemMoves.run() },
    { name: 'per-diem-card-link', scope: 'market', everyMs: PER_DIEM_CARD_LINK_CYCLE_MS, run: () => perDiemCardLink.run() },
    // Once per 6-hour bucket across the club (T-1465), not once per worker timer: the club lock only keeps two runs from going at once.
    cycle({ name: 'projection-card-sweep', scope: 'club', everyMs: PROJECTION_CARD_SWEEP_CYCLE_MS, run: () => projectionCardSweep.run(), recorded: cardSweepRecorded }, pgCycleLog(db), clock),
    { name: 'projection-backfill', scope: 'market', everyMs: PROJECTION_BACKFILL_CYCLE_MS, run: () => projectionBackfill.run() },
    { name: 'addon-fulfil', scope: 'market', everyMs: ADDON_FULFIL_CYCLE_MS, run: addonFulfil },
    { name: 'esim-usage', scope: 'market', everyMs: ESIM_USAGE_CYCLE_MS, run: () => esim.poll(clock()) },
    daily({ name: 'balance-proof', scope: 'club', at: NIGHTLY['balance-proof'], run: (now) => proof.run(now) }, runs, clock),
    daily(
      {
        name: 'catalogue-sync',
        scope: 'market',
        at: NIGHTLY['catalogue-sync'],
        run: async () => ({
          esim: await sync.syncEsim(providerOf('esim'), registry.resolve<EsimPort>('esim', market), catalogue.esim.countries),
          insurance: await sync.syncInsurance(providerOf('insurance'), registry.resolve<InsurancePort>('insurance', market), catalogue.insurance.products),
        }),
      },
      marketRuns,
      clock,
    ),
    daily({ name: 'kyb-rescreen', scope: 'market', at: NIGHTLY['kyb-rescreen'], run: () => rescreen.run() }, marketRuns, clock),
    daily({ name: 'kyb-refresh', scope: 'club', at: NIGHTLY['kyb-refresh'], run: (now) => refresh.run(now) }, runs, clock),
    daily({ name: 'partner-recon', scope: 'market', at: NIGHTLY['partner-recon'], run: partnerRecon }, marketRuns, clock),
    daily({ name: 'deposit-reconcile', scope: 'market', at: NIGHTLY['deposit-reconcile'], run: (now) => depositRecon.run(now) }, marketRuns, clock),
    daily({ name: 'directory-report', scope: 'market', at: NIGHTLY['directory-report'], run: () => drift.report() }, marketRuns, clock),
    daily({ name: 'projection-recon', scope: 'market', at: NIGHTLY['projection-recon'], run: (now) => projectionRecon.run(now) }, marketRuns, clock),
    daily({ name: 'us-banking-recon', scope: 'market', at: NIGHTLY['us-banking-recon'], run: (now) => usRecon.run(now) }, marketRuns, clock),
    // Each submitted or 120-day Crowded refund read once and compared (T-1484); the instance is built once so its day guard holds across ticks.
    daily({ name: 'refund-recon', scope: 'market', at: NIGHTLY['refund-recon'], run: ((r: RefundRecon) => (now: Date) => r.run(now))(new RefundRecon({ db, transfers: s.transfers, port: () => registry.resolve<FundingPort>('funding', market), crowdedMarkets: () => crowdedFundingMarkets(registry), market, clock })) }, marketRuns, clock),
    // The panel's run asks past the in-process day guard (`force`), then records the day as `daily`'s own `runNow` does (T-1470).
    {
      ...daily({ name: 'hosted-load-recon', scope: 'market', at: NIGHTLY['hosted-load-recon'], run: (now) => hostedRecon.run(now) }, marketRuns, clock),
      runNow: async () => {
        const started = clock();
        const value = await hostedRecon.run(started, { force: true });
        await marketRuns.record('hosted-load-recon', israelClock(started).day, started, clock());
        return value;
      },
    },
  ];
}

/** Job-like modules the table leaves out, each with the reason. A path is relative to `apps/worker/src`. */
export const JOB_EXCLUSIONS: Readonly<Record<string, string>> = {
  'cards/issue-workflow.ts': 'started by a KYC approval, not on a cycle',
};
