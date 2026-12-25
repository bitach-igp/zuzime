// Application metrics as CloudWatch Embedded Metric Format lines (T-0053). One JSON object per line on stdout; CloudWatch Logs
// turns the `_aws` block into metrics, so there is no agent, no SDK call, no network and no new dependency, and nothing on the
// authorisation path waits on anything. These are the series the runbooks alert on (docs/runbooks/README.md, "Alerts that page").
//
// Three rules hold by construction, like the logger's redaction (log.ts):
//  - Dimensions are a CLOSED set (market, port, job, state, provider, reason). A metric names the dimensions it may carry; anything else is dropped
//    with the whole line, and `validateDimensions` throws for it so a test fails. A dimension value is a short identifier or a
//    member of a fixed list, never an id: a member, account or transfer id cannot become a dimension, because the value that
//    would carry it is refused. High-cardinality dimensions are a bill and a leak.
//  - Emitting never throws and never blocks: the default sink is one synchronous stdout write inside try/catch, and `guarded`
//    wraps any injected emitter the same way. A failing emitter must never change a JIT decision, a job or a transfer.
//  - Values are plain numbers for monitoring, not money. `recon.break_open_usd` is whole dollars as a number made from bigint
//    minor units with `minorToNumber`; it is read by an alarm and never added to a ledger, converted or paid out.

/** The closed set of metric dimensions. */
export const METRIC_DIMENSIONS = ['market', 'port', 'job', 'state', 'provider', 'reason'] as const;
export type MetricDimension = (typeof METRIC_DIMENSIONS)[number];
/** CloudWatch StandardUnit values only: an unknown unit makes CloudWatch drop the metric. `recon.break_oldest_h` is hours but declared `None` (CloudWatch has no hour unit); the name carries the unit. */
export type MetricUnit = 'Count' | 'Milliseconds' | 'Seconds' | 'None';

export const METRICS_NAMESPACE = 'Zuz';

export interface MetricDef {
  unit: MetricUnit;
  /** The dimension set an alarm matches exactly (T-0054). */
  dimensions: readonly MetricDimension[];
  /** Added to the same line as a second dimension set when given, so the alarmed series (`dimensions` alone) is unchanged. */
  optional?: readonly MetricDimension[];
}

/** Every metric, its unit and the dimensions it carries. The runbook alarms (T-0054) match these exactly. */
export const METRIC_DEFS = {
  'jit.decision_ms': { unit: 'Milliseconds', dimensions: [] },
  'jit.error': { unit: 'Count', dimensions: [] },
  'webhook.lag_s': { unit: 'Seconds', dimensions: ['market'] },
  'job.failure': { unit: 'Count', dimensions: ['job'] },
  'job.age_s': { unit: 'Seconds', dimensions: ['job'] },
  'recon.break_open_usd': { unit: 'None', dimensions: [] },
  'recon.break_oldest_h': { unit: 'None', dimensions: [] },
  'transfer.stuck': { unit: 'Seconds', dimensions: ['state', 'market'] },
  // {port} is what the port alarms read; {port, provider} is the same count split by the bound vendor (T-0689). One line carries both.
  'provider.error': { unit: 'Count', dimensions: ['port'], optional: ['provider'] },
  // A webhook whose signature (or freshness) failed verification. Not alarmed: a burst is a forged-traffic signal read on the dashboard.
  'webhook.rejected': { unit: 'Count', dimensions: ['provider', 'reason'] },
  // A directory deprovision processed more than 15 minutes after the IdP emitted it (REQ-AUTH-008, T-0790): the promise made observable.
  'staff.deprovision_lag_s': { unit: 'Seconds', dimensions: [] },
  // A signed directory event the org IdP adapter refused (reason: its closed error code, lower-case); a real removal may have been dropped.
  'staff.deprovision_refused': { unit: 'Count', dimensions: ['reason'] },
  // The drift sweep (T-0791): staff removed because the directory dropped them (reason: inactive | missing); a webhook was lost or late.
  'staff.drift_corrected': { unit: 'Count', dimensions: ['reason'] },
  // A directory the sweep did not act on (reason: a closed list, see directory-drift.ts); an empty or failed read is never read as "everyone left".
  'staff.drift_refused': { unit: 'Count', dimensions: ['reason'] },
  // A drift removal whose role or session step failed 20 times and is no longer retried (a marker and an audit row stay); someone may keep access.
  'staff.drift_finish_abandoned': { unit: 'Count', dimensions: [] },
  // Directory users with no staff link, counted by the nightly report and never acted on.
  'staff.directory_unlinked': { unit: 'Count', dimensions: [] },
  // A staff SSO attempt refused (T-0792; reason: a closed list, see SSO_REFUSAL_REASONS). Every refusal looks the same to the caller, so this is the only place a brute force shows.
  'staff.sso_refused': { unit: 'Count', dimensions: ['reason'] },
  // Option D of T-1126 (T-1141): every staff SSO link written, and every invite accepted through SSO. No dimensions (an institution id is never a
  // dimension); the matching log line carries the institution id. Alarmed: any occurrence pages, because a link is what an account takeover through
  // the IdP looks like, and a legitimate link is rare and expected.
  'staff.sso_link_written': { unit: 'Count', dimensions: [] },
  'staff.sso_invite_accepted': { unit: 'Count', dimensions: [] },
  // A security alert (new device, passkey added) that will never be sent (T-1127): its last try failed, or it left the 7-day window
  // undelivered. No dimensions (a party or device id is never a dimension). Alarmed as a ticket.
  'auth.alert_undelivered': { unit: 'Count', dimensions: [] },
  // A delivery event (T-1426) answered 503 because the SNS signing certificate could not be fetched (T-1427, from the T-1426 review). Nothing is stored for it, so without
  // this an attack that burns the certificate budget is invisible. provider: ses | eum-sms (the notify vendor, never an id). The alarm is T-1428's.
  'notify.delivery_events.cert_unavailable': { unit: 'Count', dimensions: ['provider'] },
  // A sign-in code start refused because the leg's hourly ceiling was reached (T-1700). No dimension and no phone; a rising count is saturation (or a
  // bulk send), read on the dashboard (no alarm, as for webhook.rejected).
  'auth.otp_ceiling_refused': { unit: 'Count', dimensions: [] },
  // Five failed passkey sign-ins in a row on one Zuz staff account (T-1627, RUN-14): one count at the fifth, no dimension (a staff id is never a dimension). Pages.
  'zuz_staff.sign_in_failures': { unit: 'Count', dimensions: [] },
  // Outbound webhooks (T-1826), counted by the worker: what a delivery run did, one line for a run that did something, and each claim of a
  // delivery (or of a whole batch) that failed. No dimensions (an institution or endpoint id is never a dimension). No alarm.
  'webhook.delivery_succeeded': { unit: 'Count', dimensions: [] },
  'webhook.delivery_failed': { unit: 'Count', dimensions: [] },
  'webhook.delivery_exhausted': { unit: 'Count', dimensions: [] },
  'webhook.delivery_unrecorded': { unit: 'Count', dimensions: [] },
  // Handed back without a request because the signing secret could not be read (T-1992, RUN-05): a rising count is an outage of the secret store.
  'webhook.delivery_deferred': { unit: 'Count', dimensions: [] },
  'webhook.claim_failed': { unit: 'Count', dimensions: [] },
  // A stored notice whose try failed, or that was dropped undelivered (T-2153), counted by the worker's release run; one the member turned off is not
  // counted. No dimensions (the template is in the log line). No alarm here.
  'notice.failed': { unit: 'Count', dimensions: [] },
} as const satisfies Record<string, MetricDef>;
export type MetricName = keyof typeof METRIC_DEFS;

/** The closed set of reasons a webhook is rejected for; a verifier's free text is mapped to one of these, never used as a label. */
export const WEBHOOK_REJECT_REASONS = ['missing_signature', 'bad_signature', 'stale', 'other'] as const;
export type WebhookRejectReason = (typeof WEBHOOK_REJECT_REASONS)[number];

/** Maps a verifier's reason text (or its absence) to the closed set. */
export function webhookRejectReason(text: string | undefined): WebhookRejectReason {
  const t = (text ?? '').toLowerCase();
  if (t.includes('no_signature') || (t.includes('missing') && t.includes('signature'))) return 'missing_signature';
  if (t.includes('stale') || t.includes('timestamp') || t.includes('tolerance')) return 'stale';
  // Crowded's own words (MISMATCH, MALFORMED) are a signature that does not hold.
  if (t.includes('signature') || t === 'mismatch' || t === 'malformed') return 'bad_signature';
  return 'other';
}

export type Dimensions = Partial<Record<MetricDimension, string>>;

const STATES: ReadonlySet<string> = new Set(['created', 'submitted', 'pending', 'pending_hold', 'settled', 'failed', 'reversed', 'cancelled']);
const MARKETS: ReadonlySet<string> = new Set(['IL', 'US']);
/** A port or job name: a short lower-case identifier. A UUID or any long hex or digit run is an id, not a name. */
const NAME = /^[a-z][a-z0-9_-]{0,39}$/;
const LOOKS_LIKE_ID = /[0-9a-f]{8}-?[0-9a-f]{4}|\d{6,}/i;

/** Throws when `dimensions` names a dimension outside the closed set, or a value that is not a bounded name. */
export function validateDimensions(dimensions: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(dimensions)) {
    if (!(METRIC_DIMENSIONS as readonly string[]).includes(name)) throw new Error(`Unknown metric dimension ${name}`);
    if (typeof value !== 'string') throw new Error(`Metric dimension ${name} needs a string`);
    const ok = name === 'market' ? MARKETS.has(value) : name === 'state' ? STATES.has(value) : NAME.test(value) && !LOOKS_LIKE_ID.test(value);
    if (!ok) throw new Error(`Metric dimension ${name} is not a bounded name`);
  }
}

/** Whole units as a number from bigint minor units, for monitoring only: 12_345n at exponent 2 is 123.45. Never feed it back into money. */
export function minorToNumber(minor: bigint, exponent = 2): number {
  const unit = 10n ** BigInt(exponent);
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const n = Number(abs / unit) + Number(abs % unit) / Number(unit);
  return negative ? -n : n;
}

export interface MetricsOptions {
  /** The sink; stdout by default. Receives one line without the newline. */
  write?: (line: string) => void;
  now?: () => Date;
  namespace?: string;
}

export interface Metrics {
  /** One line, one or more metrics sharing one dimension set. Never throws. */
  put(values: Partial<Record<MetricName, number>>, dimensions?: Dimensions): void;
  jitDecision(ms: number, error: boolean): void;
  webhookLag(seconds: number, market: string): void;
  jobFailure(job: string): void;
  jobAge(job: string, seconds: number): void;
  reconBreakOpenUsd(dollars: number): void;
  reconBreakOldestHours(hours: number): void;
  transferStuck(state: string, market: string, seconds: number): void;
  /** `provider` is the bound vendor's short name (a registry binding name), never an id. */
  providerError(port: string, provider?: string): void;
  webhookRejected(provider: string, reason: WebhookRejectReason): void;
  /** One delivery-event request answered 503 for want of the signing certificate (T-1427). `provider` is the notify vendor: `ses` or `eum-sms`. */
  deliveryEventsCertUnavailable(provider: 'ses' | 'eum-sms'): void;
  /** One sign-in code start refused by the SMS leg's hourly ceiling (T-1700). */
  authOtpCeilingRefused(): void;
}

function build(put: Metrics['put']): Metrics {
  return {
    put,
    jitDecision: (ms, error) => put({ 'jit.decision_ms': ms, 'jit.error': error ? 1 : 0 }),
    webhookLag: (seconds, market) => put({ 'webhook.lag_s': seconds }, { market }),
    jobFailure: (job) => put({ 'job.failure': 1 }, { job }),
    jobAge: (job, seconds) => put({ 'job.age_s': seconds }, { job }),
    reconBreakOpenUsd: (dollars) => put({ 'recon.break_open_usd': dollars }),
    reconBreakOldestHours: (hours) => put({ 'recon.break_oldest_h': hours }),
    transferStuck: (state, market, seconds) => put({ 'transfer.stuck': seconds }, { state, market }),
    providerError: (port, provider) => put({ 'provider.error': 1 }, { port, ...(provider ? { provider } : {}) }),
    webhookRejected: (provider, reason) => put({ 'webhook.rejected': 1 }, { provider, reason }),
    deliveryEventsCertUnavailable: (provider) => put({ 'notify.delivery_events.cert_unavailable': 1 }, { provider }),
    authOtpCeilingRefused: () => put({ 'auth.otp_ceiling_refused': 1 }),
  };
}

export function createMetrics(options: MetricsOptions = {}): Metrics {
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const namespace = options.namespace ?? METRICS_NAMESPACE;
  return build((values, dimensions = {}) => {
    try {
      validateDimensions(dimensions);
      const entries = Object.entries(values).filter((e): e is [MetricName, number] => e[0] in METRIC_DEFS && typeof e[1] === 'number' && Number.isFinite(e[1]));
      if (entries.length === 0) return;
      const keys = Object.keys(dimensions);
      // A metric carries only the dimensions it names (required, plus the optional ones it lists); a line that mixes in another is
      // dropped, not trimmed. Optional dimensions make a second dimension set on the same line.
      const defOf = (name: MetricName): MetricDef => METRIC_DEFS[name];
      const required = (d: MetricDef): readonly string[] => d.dimensions;
      const allowed = (d: MetricDef): readonly string[] => [...d.dimensions, ...(d.optional ?? [])];
      if (entries.some(([name]) => !required(defOf(name)).every((d) => keys.includes(d)) || keys.some((k) => !allowed(defOf(name)).includes(k)))) return;
      const base = keys.filter((k) => entries.every(([name]) => required(defOf(name)).includes(k)));
      const sets = base.length === keys.length ? [keys] : [base, keys];
      write(
        JSON.stringify({
          _aws: { Timestamp: now().getTime(), CloudWatchMetrics: [{ Namespace: namespace, Dimensions: sets, Metrics: entries.map(([name]) => ({ Name: name, Unit: METRIC_DEFS[name].unit })) }] },
          ...dimensions,
          ...Object.fromEntries(entries),
        }),
      );
    } catch {
      // Monitoring is best effort: a bad line or a broken sink is lost, never raised.
    }
  });
}

/** The same emitter with every method wrapped so that nothing an injected emitter does (a throw, a missing method) can reach the caller. */
export function guarded(inner: Metrics): Metrics {
  const names = Object.keys(build(() => undefined));
  const safe = Object.fromEntries(
    names.map((k) => [
      k,
      (...a: unknown[]): void => {
        try {
          (inner as unknown as Record<string, ((...x: unknown[]) => void) | undefined>)[k]?.(...a);
        } catch {
          // monitoring never raises
        }
      },
    ]),
  );
  return safe as unknown as Metrics;
}

/** The process-wide default: stdout. */
export const stdoutMetrics: Metrics = createMetrics();
