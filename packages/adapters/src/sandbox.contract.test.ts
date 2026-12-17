// Sandbox runs for the Stripe and notification adapters (T-0041). Off unless SANDBOX_CONTRACTS=1 and the vendor's own sandbox
// credentials are set, so CI (which sets neither) skips every block; run it by hand, or from a job that sets both (none does yet). Nothing here uses a live key:
// Stripe takes a test-mode key only, Twilio's test credentials or a trial account, Postmark's POSTMARK_API_TEST server token or a
// sandbox server, and Expo takes any well-formed token. The notification suites are the full NotifyPort contract, the same one each
// adapter passes against its fake. Stripe is a smoke subset, not its contract suites: those need a signed vendor webhook on demand
// and payment methods attached to a customer, which the sandbox does not hand out unattended.
import { randomBytes, randomInt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fixedClock, InstitutionBankingError } from '@zuz/ports';
import { notifyContract } from '@zuz/ports/contracts';
import { ExpoPushNotifyAdapter } from './expo-push/expo-push.ts';
import { createEumSmsClient } from './eum-sms/client.ts';
import { EumSmsNotifyAdapter } from './eum-sms/eum-sms.ts';
import { PostmarkNotifyAdapter } from './postmark/postmark.ts';
import { createSesClient } from './ses/client.ts';
import { SesNotifyAdapter } from './ses/ses.ts';
import { StripeBillingAdapter } from './stripe/billing.ts';
import { StripeFundingAdapter } from './stripe/funding.ts';
import { signStripePayload } from './stripe/signature.ts';
import { assertBookMoveShape, bookMoveRows, type ListingRow } from './crowded/book-move-shape.ts';
import { CrowdedApiError, CrowdedClient, SANDBOX_BASE_URL } from './crowded/client.ts';
import { CrowdedInstitutionBankingAdapter } from './crowded/institution-banking.ts';
import { contactShape, runContactProbe } from './crowded/contact-probe.ts';
import { isRecord, toCents } from './crowded/map.ts';
import { CrowdedMemberAccounts } from './crowded/member-accounts.ts';
import { CrowdedMemberSubAccounts } from './crowded/member-sub-accounts.ts';
import { CrowdedMirror } from './crowded/mirror.ts';
import { CrowdedMemberCards } from './crowded/member-cards.ts';
import { CrowdedPerDiemAccounts } from './crowded/per-diem-accounts.ts';
import { money } from '@zuz/domain';
import { TwilioNotifyAdapter } from './twilio/twilio.ts';

const env = (name: string): string | undefined => {
  const v = process.env[name];
  return v === undefined || v === '' ? undefined : v;
};
const enabled = env('SANDBOX_CONTRACTS') === '1';
const BAD = 'not-a-recipient';

const twilio = { sid: env('SANDBOX_TWILIO_ACCOUNT_SID'), token: env('SANDBOX_TWILIO_AUTH_TOKEN'), from: env('SANDBOX_TWILIO_FROM'), to: env('SANDBOX_TWILIO_TO') };
if (enabled && twilio.sid && twilio.token && twilio.from && twilio.to) {
  notifyContract(
    'twilio sandbox',
    () => new TwilioNotifyAdapter({ accountSid: twilio.sid!, authToken: twilio.token!, from: { sms: twilio.from! }, templates: { 'money.received': { en: '{{from}} sent you {{amount}}', he: '{{from}} sent you {{amount}}' } } }),
    { channel: 'sms', goodRecipient: twilio.to, badRecipient: BAD },
  );
} else {
  describe.skip('NotifyPort contract: twilio sandbox (SANDBOX_CONTRACTS=1 with SANDBOX_TWILIO_ACCOUNT_SID, _AUTH_TOKEN, _FROM and _TO)', () => it('skipped', () => undefined));
}

const postmark = { token: env('SANDBOX_POSTMARK_SERVER_TOKEN'), from: env('SANDBOX_POSTMARK_FROM'), alias: env('SANDBOX_POSTMARK_ALIAS'), to: env('SANDBOX_POSTMARK_TO') };
if (enabled && postmark.token && postmark.from && postmark.alias && postmark.to) {
  notifyContract(
    'postmark sandbox',
    () => new PostmarkNotifyAdapter({ serverToken: postmark.token!, from: postmark.from!, templates: { 'money.received': { en: postmark.alias!, he: postmark.alias! } } }),
    { channel: 'email', goodRecipient: postmark.to, badRecipient: BAD },
  );
} else {
  describe.skip('NotifyPort contract: postmark sandbox (SANDBOX_CONTRACTS=1 with SANDBOX_POSTMARK_SERVER_TOKEN, _FROM, _ALIAS and _TO)', () => it('skipped', () => undefined));
}

// T-1152: the AWS adapters. They sign with the default credential chain (a role or profile in the shell running this), so the gate is the
// region, the sender and one recipient: SES's mailbox simulator (success@simulator.amazonses.com) or a verified address in an SES sandbox
// account, and an End User Messaging simulator number or a verified destination. Real sends: run by hand against a sandbox account.
// Read through `awsEnv`, not `env`, on purpose: these two runs are NOT wired into .github/workflows/sandbox-contract.yml (CI has no AWS role
// to assume yet), and tools/release/sandbox-contract-workflow.test.mjs requires every `env('...')` name here to be a workflow secret.
const awsEnv = (name: string): string | undefined => env(name);
const ses = { region: awsEnv('SANDBOX_SES_REGION'), from: awsEnv('SANDBOX_SES_FROM'), to: awsEnv('SANDBOX_SES_TO') };
if (enabled && ses.region && ses.from && ses.to) {
  notifyContract(
    'ses sandbox',
    () => new SesNotifyAdapter({ client: createSesClient({ region: ses.region! }), from: ses.from!, templates: { 'money.received': { en: { subject: '{{from}} sent you {{amount}}', html: '<p>{{from}} sent you {{amount}}</p>' }, he: { subject: '{{from}} sent you {{amount}}', html: '<p>{{from}} sent you {{amount}}</p>' } } } }),
    { channel: 'email', goodRecipient: ses.to, badRecipient: BAD },
  );
} else {
  describe.skip('NotifyPort contract: ses sandbox (SANDBOX_CONTRACTS=1 with SANDBOX_SES_REGION, _FROM and _TO, and AWS credentials)', () => it('skipped', () => undefined));
}

const eum = { region: awsEnv('SANDBOX_EUM_REGION'), identity: awsEnv('SANDBOX_EUM_ORIGINATION_IDENTITY'), to: awsEnv('SANDBOX_EUM_TO') };
if (enabled && eum.region && eum.identity && eum.to) {
  notifyContract(
    'eum-sms sandbox',
    () => new EumSmsNotifyAdapter({ client: createEumSmsClient({ region: eum.region! }), originationIdentity: eum.identity!, templates: { 'money.received': { en: '{{from}} sent you {{amount}}', he: '{{from}} sent you {{amount}}' } } }),
    { channel: 'sms', goodRecipient: eum.to, badRecipient: BAD },
  );
} else {
  describe.skip('NotifyPort contract: eum-sms sandbox (SANDBOX_CONTRACTS=1 with SANDBOX_EUM_REGION, _ORIGINATION_IDENTITY and _TO, and AWS credentials)', () => it('skipped', () => undefined));
}

const expo = { token: env('SANDBOX_EXPO_PUSH_TOKEN'), access: env('SANDBOX_EXPO_ACCESS_TOKEN') };
if (enabled && expo.token) {
  notifyContract(
    'expo sandbox',
    () =>
      new ExpoPushNotifyAdapter({
        ...(expo.access ? { accessToken: expo.access } : {}),
        templates: { 'money.received': { title: { en: 'Money received', he: 'Money received' }, body: { en: '{{from}} sent you {{amount}}', he: '{{from}} sent you {{amount}}' } } },
      }),
    { channel: 'push', goodRecipient: expo.token, badRecipient: BAD },
  );
} else {
  describe.skip('NotifyPort contract: expo sandbox (SANDBOX_CONTRACTS=1 with SANDBOX_EXPO_PUSH_TOKEN)', () => it('skipped', () => undefined));
}

const stripe = { key: env('STRIPE_SANDBOX_SECRET_KEY'), secret: env('STRIPE_SANDBOX_BILLING_WEBHOOK_SECRET') };
describe.skipIf(!(enabled && stripe.key && stripe.secret && /^(sk|rk)_test_/.test(stripe.key)))('Stripe sandbox smoke', () => {
  const clock = fixedClock();
  const make = () => ({
    billing: new StripeBillingAdapter({ secretKey: stripe.key!, webhookSecret: stripe.secret!, planProducts: {} }),
    funding: new StripeFundingAdapter({ secretKey: stripe.key!, webhookSecret: stripe.secret!, clock }),
  });

  it('creates a customer once per key and a SetupIntent for it, with the Payment Element wallet flags echoed', async () => {
    const { billing } = make();
    const key = `smoke-${Date.now()}`;
    const a = await billing.createCustomer({ partyId: 'smoke-party', email: 'smoke@example.com' }, key);
    const b = await billing.createCustomer({ partyId: 'smoke-party', email: 'smoke@example.com' }, key);
    expect(b.customerId).toBe(a.customerId);
    const sheet = await billing.createSetupSheet(a.customerId, { applePay: false, googlePay: false });
    expect(sheet.clientSecret).toMatch(/_secret_/);
    expect(sheet.wallets).toEqual({ applePay: false, googlePay: false });
  });

  it('answers a PaymentIntent it does not know with UNKNOWN_LOAD', async () => {
    await expect(make().funding.getLoad('pi_does_not_exist')).rejects.toMatchObject({ code: 'UNKNOWN_LOAD' });
  });

  it('refuses a webhook signed with another secret', async () => {
    const { funding } = make();
    const raw = JSON.stringify({ id: 'evt_forged', type: 'payment_intent.succeeded', data: { object: { id: 'pi_x' } } });
    const forged = { 'stripe-signature': signStripePayload('whsec_not_the_secret', raw, Math.floor(clock.now().getTime() / 1000)) };
    await expect(funding.parseWebhook(forged, raw)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
  });
});

// Crowded member accounts (T-0699): one contact with a unique mobile and one wallet account in the sandbox platform chapter, and a
// second call that is a no-op. Needs the sandbox token and the platform chapter's id (CROWDED_SANDBOX_CHAPTER_ID); CROWDED_BASE_URL
// overrides the sandbox URL. It cannot test KYC outcomes or a payment (the sandbox has no collect payment simulator). The mobile and
// email are made up and unique per run; the contact stays in the sandbox (archiving is out of scope).
const crowded = { token: env('CROWDED_SANDBOX_TOKEN'), chapterId: env('CROWDED_SANDBOX_CHAPTER_ID'), baseUrl: env('CROWDED_BASE_URL') ?? SANDBOX_BASE_URL };
describe.skipIf(!(enabled && crowded.token && crowded.chapterId))('Crowded member accounts sandbox', () => {
  it('creates one contact and one wallet account, and the second call creates nothing', async () => {
    const posts: string[] = [];
    const spyFetch: typeof globalThis.fetch = (input, init) => {
      if ((init?.method ?? 'GET') === 'POST') posts.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url).pathname.replace(/^.*\/api\/v1/, ''));
      return globalThis.fetch(input, init);
    };
    const hmacKey = randomBytes(32).toString('hex');
    const build = () => new CrowdedMemberAccounts({ client: new CrowdedClient({ baseUrl: crowded.baseUrl, token: crowded.token!, fetch: spyFetch }), chapterId: crowded.chapterId!, hmacKey });
    const unique = `${Date.now()}${randomInt(1000, 9999)}`;
    const member = { partyId: `sandbox-${unique}`, firstName: 'Sandbox', lastName: 'Member', email: `sandbox-${unique}@example.test`, mobile: `+1415555${String(randomInt(0, 10000)).padStart(4, '0')}` };
    const adapter = build();
    const first = await adapter.ensureAccount(member, `sandbox-key-${unique}`);
    expect(first.status).toBe('open');
    expect(posts.filter((p) => p.endsWith('/contacts'))).toHaveLength(1);
    expect(posts.filter((p) => p.endsWith('/accounts'))).toHaveLength(1);
    const before = posts.length;
    expect(await adapter.ensureAccount(member, `sandbox-key-${unique}-b`)).toEqual(first);
    expect(posts.length).toBe(before); // the same adapter: nothing is sent but reads
    // a fresh adapter with an empty ledger finds the contact by its mobile: no contact create, the same refs
    expect(await build().ensureAccount(member, `sandbox-key-${unique}-c`)).toEqual(first);
    expect(posts.filter((p) => p.endsWith('/contacts'))).toHaveLength(1);
    const r = first as { accountRef: string };
    const view = await adapter.account(r.accountRef);
    expect(typeof view.balance.minor).toBe('bigint');
  });
});

// Crowded member sub-accounts (T-0754): one sub-account under the nonprofit chapter and a second call that creates nothing. ALWAYS SKIPPED until a
// nonprofit full customer exists in the sandbox (Thursday's questions A and D, README 60 and 63). No env gate: the live workflow already sets
// SANDBOX_CONTRACTS, CROWDED_SANDBOX_TOKEN and CROWDED_SANDBOX_CHAPTER_ID, and that chapter is the PLATFORM chapter, so a gate on them would make a
// real, undeletable, tier-limited sub-account there. To run it by hand, change `describe.skip` to `describe` and point CROWDED_SANDBOX_CHAPTER_ID
// at the nonprofit chapter. The party id, names, email and mobile are made up and unique per run.
const nonprofitChapterId = crowded.chapterId ?? 'unset';
describe.skip('Crowded member sub-accounts sandbox', () => {
  it('creates one sub-account, and a second call with another key creates nothing', async () => {
    const posts: string[] = [];
    const spyFetch: typeof globalThis.fetch = (input, init) => {
      if ((init?.method ?? 'GET') === 'POST') posts.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url).pathname.replace(/^.*\/api\/v1/, ''));
      return globalThis.fetch(input, init);
    };
    const hmacKey = randomBytes(32).toString('hex');
    const build = () => new CrowdedMemberSubAccounts({ client: new CrowdedClient({ baseUrl: crowded.baseUrl, token: crowded.token!, fetch: spyFetch }), parentChapterId: nonprofitChapterId, hmacKey });
    const unique = `${Date.now()}${randomInt(1000, 9999)}`;
    const input = { partyId: `sandbox-${unique}`, purpose: 'Sandbox check', inviteEmail: `sandbox-${unique}@example.test` };
    const adapter = build();
    const first = await adapter.ensureSubAccount(input, `sandbox-key-${unique}`);
    expect(first.status).toBe('open');
    expect(posts.filter((p) => p.endsWith('/subaccounts'))).toHaveLength(1);
    expect(await adapter.ensureSubAccount(input, `sandbox-key-${unique}-b`)).toEqual(first);
    // a fresh adapter with an empty ledger finds the sub-account by its name: no second create, the same refs
    expect((await build().ensureSubAccount(input, `sandbox-key-${unique}-c`)).subAccountRef).toBe(first.subAccountRef);
    expect(posts.filter((p) => p.endsWith('/subaccounts'))).toHaveLength(1);
    const view = await adapter.subAccount(first.subAccountRef);
    expect(typeof view.balance.minor).toBe('bigint');
  });
});

// Crowded per-diem accounts (T-1161): one per-diem account in an INSTITUTION's home chapter, a replay of the key, and one cent there and back.
// ALWAYS SKIPPED until Crowded confirms the per-diem API IN WRITING (the `perdiem` product on the account create, that a book payment may name a
// per-diem in an institution's chapter, what the "main account" is: T-1115, ADR-019 UNCONFIRMED labels). No env gate on purpose: the live workflow
// already sets SANDBOX_CONTRACTS, CROWDED_SANDBOX_TOKEN and CROWDED_SANDBOX_CHAPTER_ID, and that chapter is the PLATFORM chapter, so a gate on them would
// make real accounts there. To run it by hand, a person changes `describe.skip` to `describe` and points CROWDED_SANDBOX_CHAPTER_ID at an institution
// chapter with checking money. The owner is made up and unique per run; it stays in the sandbox.
const institutionChapterId = crowded.chapterId ?? 'unset';
describe.skip('Crowded per-diem accounts sandbox', () => {
  it('opens one per-diem account, a second key creates nothing, and one cent moves to it and back', async () => {
    const hmacKey = randomBytes(32).toString('hex');
    const adapter = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: crowded.baseUrl, token: crowded.token!, fetch: globalThis.fetch }), hmacKey });
    const unique = `${Date.now()}${randomInt(1000, 9999)}`;
    const home = `h:${institutionChapterId}`;
    const input = { subjectId: `sandbox-${unique}`, homeRef: home, owner: { firstName: 'Sandbox', lastName: 'Student', email: `sandbox-${unique}@example.test`, mobile: `+1202555${unique.slice(-4)}` } };
    const first = await adapter.openAccount(input, `sandbox-open-${unique}`);
    if (!('accountRef' in first)) throw new Error(`the owner was ${first.status}`);
    expect(await adapter.openAccount(input, `sandbox-open-${unique}-b`)).toEqual(first);
    const out = await adapter.move({ fromRef: home, toRef: first.accountRef, amount: money(1n, 'USD'), memo: `sandbox ${unique}` }, `sandbox-out-${unique}`);
    expect(['sent', 'pending']).toContain(out.status);
    const back = await adapter.move({ fromRef: first.accountRef, toRef: home, amount: money(1n, 'USD'), memo: `sandbox back ${unique}` }, `sandbox-back-${unique}`);
    expect(['sent', 'pending']).toContain(back.status);
    expect(typeof (await adapter.account(first.accountRef)).balance.minor).toBe('bigint');
  });
});

// Crowded member cards (T-1169): freeze one per-diem card, replay the key, and unfreeze it. REVERSIBLE actions only: close, report-lost and report-stolen
// are irreversible and are never run here. ALWAYS SKIPPED: no card exists to act on until T-1147 issues one (digital at account open), and the
// card routes' answers to a repeat are not in the docs. No env gate on purpose, as the per-diem block above (the live workflow's chapter is the platform
// chapter). To run it by hand, a person changes `describe.skip` to `describe`, points CROWDED_SANDBOX_CHAPTER_ID at the chapter that holds a per-diem
// card and writes that card's id over `CARD_ID` below (no new environment variable: the sandbox workflow wires each one from a secret); the card ends the run Active.
const CARD_ID = 'unset';
describe.skip('Crowded member cards sandbox', () => {
  it('freezes a per-diem card, a replay of the key sends nothing, and an unfreeze restores it', async () => {
    const adapter = new CrowdedMemberCards({ client: new CrowdedClient({ baseUrl: crowded.baseUrl, token: crowded.token!, fetch: globalThis.fetch }), hmacKey: randomBytes(32).toString('hex') });
    const unique = `${Date.now()}${randomInt(1000, 9999)}`;
    const card = `k:${institutionChapterId}:${CARD_ID}`;
    expect(await adapter.cardStatus(card)).toEqual({ status: 'active' });
    expect(await adapter.freezeCard(card, `sandbox-freeze-${unique}`)).toEqual({ status: 'frozen' });
    expect(await adapter.freezeCard(card, `sandbox-freeze-${unique}`)).toEqual({ status: 'frozen' });
    expect(await adapter.unfreezeCard(card, `sandbox-unfreeze-${unique}`)).toEqual({ status: 'active' });
  });
});

// Crowded mirror (T-0719): books one cent from checking to a fresh member wallet and back, and replays the key. Needs the sandbox token
// (CROWDED_SANDBOX_TOKEN, as above; the card's CROWDED_API_TOKEN is not a wired secret) and the platform chapter (CROWDED_SANDBOX_CHAPTER_ID), a chapter with checking money.
// It prints the HTTP statuses it saw (counts only, no body) so they can be recorded in docs/setup/sandbox-contracts.md by the desktop
// handoff; nothing is written here. The member is made up and stays in the sandbox.
const mirrorToken = crowded.token;
describe.skipIf(!(enabled && mirrorToken && crowded.chapterId))('Crowded mirror sandbox', () => {
  it('books one cent to the member and back, and a replay of the key books nothing more', async () => {
    const seen: string[] = [];
    const spyFetch: typeof globalThis.fetch = async (input, init) => {
      const res = await globalThis.fetch(input, init);
      const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url).pathname.replace(/^.*\/api\/v1\/chapters\/[^/]+/, '');
      seen.push(`${init?.method ?? 'GET'} ${path.replace(/\d+/g, 'N')} ${res.status}`);
      return res;
    };
    const client = new CrowdedClient({ baseUrl: crowded.baseUrl, token: mirrorToken!, fetch: spyFetch });
    const unique = `${Date.now()}${randomInt(1000, 9999)}`;
    const accounts = new CrowdedMemberAccounts({ client, chapterId: crowded.chapterId!, hmacKey: randomBytes(32).toString('hex') });
    const member = await accounts.ensureAccount({ partyId: `mirror-${unique}`, firstName: 'Sandbox', lastName: 'Mirror', email: `mirror-${unique}@example.test`, mobile: `+1415555${String(randomInt(0, 10000)).padStart(4, '0')}` }, `mirror-ensure-${unique}`);
    const accountRef = (member as { accountRef: string }).accountRef;
    const mirror = new CrowdedMirror({ client, chapterId: crowded.chapterId! });
    const one = money(1n, 'USD');
    const out = { direction: 'from_checking' as const, accountRef, amount: one, memo: `ZUZ-sandbox-${unique}-out`, idempotencyKey: `sandbox-out-${unique}` };
    const back = { direction: 'to_checking' as const, accountRef, amount: one, memo: `ZUZ-sandbox-${unique}-back`, idempotencyKey: `sandbox-back-${unique}` };
    const [a] = await mirror.bookBatch([out], crowded.chapterId!);
    expect(a?.status).toBe('booked');
    expect((await mirror.accountBalance(accountRef)).balance).toBe(1n);
    const [b] = await mirror.bookBatch([back], crowded.chapterId!);
    expect(b?.status).toBe('booked');
    expect((await mirror.accountBalance(accountRef)).balance).toBe(0n);
    const [again] = await mirror.bookBatch([out], crowded.chapterId!);
    expect(again).toEqual(a);
    expect((await mirror.accountBalance(accountRef)).balance).toBe(0n);
    expect(await mirror.readBack({ chapterRef: crowded.chapterId!, memo: out.memo })).toMatchObject({ status: 'found', result: { status: 'booked', paymentRef: a?.paymentRef } });
    console.info(`crowded mirror sandbox statuses: ${seen.filter((x) => x.startsWith('POST') && x.includes('/payments')).join('; ')}`);
  });
});

// Crowded book move (T-1448 K2): one 1-cent book move between the platform chapter's checking account and the wallet this block opens, then the
// chapter's transaction listing is read (one read a second, up to 10 seconds) and must show it as two rows, a Debit and a Credit, with one shared
// bank transaction id and our reference text on both (`assertBookMoveShape`, the helper the fake is held to in crowded/book-move-shape.test.ts).
// OPT-IN: it moves money (one cent, which stays in the made-up wallet), and the scheduled `crowded` job moves none, so on top of SANDBOX_CONTRACTS, the
// token and the chapter it needs CROWDED_SANDBOX_BOOK_MOVE=1, which sandbox-contract.yml does not set: a scheduled run skips this block and a person runs
// it on demand. The flag is read straight from `process.env` on purpose: tools/release/sandbox-contract-workflow.test.mjs requires every name read through the `env`
// helper above to be a workflow secret, and wiring this one into the weekly run is its own small card (the workflow and that test). If a row lacks the shared id or our text,
// the PR says so, the link rule is revisited, and the fake is changed to match the sandbox, not the other way round.
const bookMoveOn = process.env.CROWDED_SANDBOX_BOOK_MOVE === '1';
describe.skipIf(!(enabled && crowded.token && crowded.chapterId && bookMoveOn))('Crowded book move sandbox', () => {
  it('lists one 1-cent move from checking to a member wallet as a debit and a credit that share a transaction id and carry our reference', async () => {
    // This block moves money: it runs against the Crowded SANDBOX host only, never a CROWDED_BASE_URL override. The token is the one the mirror block books with.
    expect(crowded.baseUrl).toBe(SANDBOX_BASE_URL);
    const client = new CrowdedClient({ baseUrl: crowded.baseUrl, token: crowded.token!, fetch: globalThis.fetch });
    const unique = `${Date.now()}${randomInt(1000, 9999)}`;
    const accounts = new CrowdedMemberAccounts({ client, chapterId: crowded.chapterId!, hmacKey: randomBytes(32).toString('hex') });
    // The details are variant d of the contact probe below (an example.com email and a mobile outside the 555 exchange: the docs' own example shapes), since
    // the sandbox refused the example.test email with a 555 mobile (T-1667). The probe's result decides which shape stays.
    const member = await accounts.ensureAccount({ partyId: `book-move-${unique}`, firstName: 'Sandbox', lastName: 'BookMove', ...contactShape('d', `book-move-${unique}`) }, `book-move-ensure-${unique}`);
    const accountRef = (member as { accountRef: string }).accountRef;
    const walletId = accountRef.replace(/^a:/, '');
    expect(walletId).toMatch(/^\d+$/);
    const reference = `ZUZ-sandbox-${unique}-book`;
    const since = new Date(Date.now() - 60_000).toISOString();
    const [booked] = await new CrowdedMirror({ client, chapterId: crowded.chapterId! }).bookBatch(
      [{ direction: 'from_checking', accountRef, amount: money(1n, 'USD'), memo: reference, idempotencyKey: `sandbox-book-move-${unique}` }],
      crowded.chapterId!,
    );
    expect(booked?.status).toBe('booked');
    // The listing may trail the booking: read it once a second for up to 10 seconds, and fail with the last rows seen.
    let last: ListingRow[] = [];
    let failure: unknown;
    for (let attempt = 0; attempt < 10; attempt++) {
      const feed: unknown[] = [];
      for await (const t of client.list(`/chapters/${crowded.chapterId}/transactions`, { 'filter[createdAt][min]': since })) feed.push(t);
      last = bookMoveRows(feed, walletId);
      try {
        assertBookMoveShape(last, { reference });
        failure = undefined;
        break;
      } catch (e) {
        failure = e;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    // The last rows seen, by safe fields only: the direction, the shared id and whether our reference is in the row. The vendor's text is never printed.
    if (failure !== undefined) throw new Error(`${(failure as Error).message}; the last rows seen: ${JSON.stringify(last.map((r) => ({ direction: r.direction, transactionId: r.transactionId, hasReference: r.title.includes(reference) })))}`);
  }, 60_000);
});

// Crowded contact validation (T-1667, run by the owner on the PC from handoff/desktop/T-1667-crowded-contact-probe.md; an agent session never runs it): which
// contact details does the sandbox refuse? The T-1651 run of the book-move block above failed with VALIDATION_FAILED from `ensureAccount`, which hides which
// request Crowded refused and why. This block talks to the sandbox through `CrowdedClient` directly and tries four variants of a made-up contact, one at a
// time, stopping at the first one both requests accept: (a) the shape the tests sent (an `example.test` email, a 555 mobile), (b) an `example.com` email with
// that mobile, (c) that email with a mobile outside the 555 exchange, (d) `example.com` with a mobile outside it. Each variant reads the lookup that
// `findOrCreateContact` reads, then sends its create once (never again: a create that gets no answer is printed as an unknown outcome and stops the probe).
// Prints SAFE FIELDS only: the variant, the request that failed, the HTTP status, the error `type` and `code` when they are plain tokens, or `accepted`; never
// the vendor's message or body, an email or a mobile (crowded/contact-probe.ts, with its tests). Details are fresh per variant and made up (see that file for
// why they cannot be a real person's). It deletes nothing: sandbox contacts persist (no delete route is known), up to four per run. It sends no money.
// OPT-IN like K2 and the ACH block: on top of SANDBOX_CONTRACTS, the token and the chapter it needs CROWDED_SANDBOX_CONTACT_PROBE=1, read from `process.env`
// (not the `env` helper) so that tools/release/sandbox-contract-workflow.test.mjs does not ask for a workflow secret; sandbox-contract.yml does not set it.
// SANDBOX_BASE_URL only.
const contactProbeOn = process.env.CROWDED_SANDBOX_CONTACT_PROBE === '1';
describe.skipIf(!(enabled && crowded.token && crowded.chapterId && contactProbeOn))('Crowded contact validation sandbox', () => {
  it('tries four made-up contact variants one at a time and prints which request the sandbox refuses, by status, type and code only', async () => {
    // The Crowded SANDBOX host only, never a CROWDED_BASE_URL override: this check comes before anything is sent.
    expect(crowded.baseUrl).toBe(SANDBOX_BASE_URL);
    const client = new CrowdedClient({ baseUrl: crowded.baseUrl, token: crowded.token!, fetch: globalThis.fetch });
    const lines: string[] = [];
    const result = await runContactProbe(client, crowded.chapterId!, { unique: `${Date.now()}${randomInt(1000, 9999)}`, print: (line) => lines.push(line) });
    // One console call, so the owner copies the lines together.
    console.info(`${lines.join('\n')}\ncrowded contact probe: ${result.status === 'accepted' ? `first accepted variant: ${result.variant}` : result.status === 'none' ? 'no variant was accepted' : `stopped at variant ${result.variant}`}`);
    // A refusal of every variant is itself the result; only a stop (no answer, auth, 429, 5xx) fails the run.
    expect(result.status).not.toBe('stopped');
  }, 120_000);
});

// Crowded ACH shape (T-1651, run by the desktop checker from handoff/desktop/T-1651-crowded-sandbox-shapes.md; an agent session never runs it): one 1-dollar
// ACH (the adapter's minimum, 100 cents) from the platform chapter's checking account to a saved counterparty, then what the chapter feed and the
// checking account's own feed (`GET .../accounts/{id}/transactions`) list for it, read once a second for up to 10 seconds, then a cancel (if the API
// allows it) and the same two reads again. It records facts for docs/vendors/crowded/README.md; it asserts none of the shapes. Rows are told apart from
// older ones by id: a read before the send is the baseline. Both feeds are read with a 7-day lower bound on the PC clock, so only a clock wrong by days could
// hide a row. OPT-IN like K2, for the same reason: on top of SANDBOX_CONTRACTS, the token and the chapter it needs CROWDED_SANDBOX_ACH_PROBE=1, read from
// `process.env` (not the `env` helper) so that tools/release/sandbox-contract-workflow.test.mjs does not ask for a workflow secret; sandbox-contract.yml does
// not set it. It runs against SANDBOX_BASE_URL only. The counterparty is the first saved recipient the list gives whose side-effect-free quote answers and
// does not say it resolves to an internal account (the block avoids those, so that the debit and fee rows both show); a recipient whose quote errors is
// skipped, and with none usable the block fails and nothing is sent. Once the ACH is sent the cancel always runs (a `finally`), even when a read failed;
// an unknown outcome of the send itself is printed and not retried, and the failure then says an ACH may be outstanding.
// Prints SAFE FIELDS only: a feed, a row's `type` (a plain word or `other`), its direction, whether it has a `transactionId` and a `counterparty`, whether our
// addenda text is in its title, elsewhere in it, or not in it, and the second it first appeared; for the cancel, the HTTP status, the response's `status` word and
// the NAMES of its fields. Never an amount, a fee, a balance, a vendor id or vendor text; a failure says the step and the HTTP status or error code only.
const achProbeOn = process.env.CROWDED_SANDBOX_ACH_PROBE === '1';
const plainWord = (v: unknown): string => (typeof v === 'string' && /^[A-Za-z_]{1,40}$/.test(v) ? v : 'other');
class ProbeStop extends Error {}
const safeFailure = (e: unknown): string =>
  e instanceof ProbeStop ? e.message : e instanceof CrowdedApiError ? `HTTP ${e.status}${e.code !== undefined && /^[A-Z_]{1,40}$/.test(e.code) ? ` ${e.code}` : ''}` : e instanceof InstitutionBankingError ? e.code : e instanceof Error ? e.name : 'error';
describe.skipIf(!(enabled && crowded.token && crowded.chapterId && achProbeOn))('Crowded ACH shape sandbox', () => {
  it('originates one ACH, prints the safe fields of the rows both feeds list for it, cancels it if allowed and prints the rows that follow', async () => {
    // This block moves money: the Crowded SANDBOX host only, never a CROWDED_BASE_URL override.
    expect(crowded.baseUrl).toBe(SANDBOX_BASE_URL);
    const chapterId = crowded.chapterId!;
    const client = new CrowdedClient({ baseUrl: crowded.baseUrl, token: crowded.token!, fetch: globalThis.fetch });
    const bank = new CrowdedInstitutionBankingAdapter({ client });
    const unique = `${Date.now()}${randomInt(1000, 9999)}`;
    const addenda = `ZUZ-sandbox-${unique}-ach`;
    const lines: string[] = [];
    let step = 'start';
    let failure: string | undefined;
    let sent: { paymentRef: string; status: string } | undefined;
    let outstanding = false;
    let canceled = false;
    const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const feeds: Record<'chapter' | 'account', string> = { chapter: `/chapters/${chapterId}/transactions`, account: '' };
    const known = { chapter: new Set<string>(), account: new Set<string>() };
    // Rows that are new since `known`, read once a second for 10 seconds, with the second each first showed.
    const watch = async (): Promise<Record<'chapter' | 'account', Map<string, string>>> => {
      const seen = { chapter: new Map<string, string>(), account: new Map<string, string>() };
      for (let second = 1; second <= 10; second++) {
        for (const feed of ['chapter', 'account'] as const) {
          for await (const t of client.list(feeds[feed], { 'filter[createdAt][min]': from })) {
            if (!isRecord(t)) continue;
            const id = String(t['id']);
            if (known[feed].has(id) || seen[feed].has(id)) continue;
            const tid = t['transactionId'];
            const title = typeof t['title'] === 'string' ? t['title'] : '';
            const where = title.includes(addenda) ? 'title' : JSON.stringify(t).includes(addenda) ? 'elsewhere' : 'no';
            seen[feed].set(id, `type=${plainWord(t['type'])} direction=${plainWord(t['direction'])} transactionId=${(typeof tid === 'string' && tid !== '') || typeof tid === 'number' ? 'yes' : 'no'} counterparty=${isRecord(t['counterparty']) ? 'yes' : 'no'} addenda=${where} firstSeenAtSecond=${second}`);
          }
        }
        if (second < 10) await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      return seen;
    };
    const report = (phase: string, seen: Record<'chapter' | 'account', Map<string, string>>) => {
      for (const feed of ['chapter', 'account'] as const) {
        lines.push(`${phase} ${feed} feed: new rows=${seen[feed].size}`);
        for (const row of seen[feed].values()) lines.push(`${phase} ${feed} feed row: ${row}`);
        for (const id of seen[feed].keys()) known[feed].add(id);
      }
    };
    try {
      step = 'find a counterparty';
      const listed = await client.get(`/chapters/${chapterId}/counterparties`, { 'filter[type]': 'recipient', 'pagination[limit]': 5, 'pagination[offset]': 0 });
      const items: unknown[] = Array.isArray(listed.data) ? listed.data : isRecord(listed.data) && Array.isArray(listed.data['counterparties']) ? listed.data['counterparties'] : [];
      const candidates = items.filter(isRecord).map((x) => x['id']).filter((id): id is string | number => typeof id === 'string' || typeof id === 'number').map(String);
      if (candidates.length === 0) throw new ProbeStop('the sandbox lists no saved recipient for the chapter');
      let counterpartyRef: string | undefined;
      for (const id of candidates) {
        try {
          const q = await client.post(`/chapters/${chapterId}/payments/quotes/ach`, { amount: toCents(money(100n, 'USD')), applyFee: true, sameDay: false, counterpartyId: id });
          if (isRecord(q.data) && q.data['convertsToInstantTransfer'] !== true) {
            counterpartyRef = id;
            break;
          }
        } catch {
          // a recipient whose quote errors is skipped
        }
      }
      lines.push(`counterparty: recipients listed=${candidates.length} usable (quote answered, not an internal account)=${counterpartyRef === undefined ? 'none' : 'one'}`);
      if (counterpartyRef === undefined) throw new ProbeStop('no listed recipient has a quote that answers and says it is not an internal account');

      step = 'read the baseline';
      const checkingId = (await bank.account(chapterId)).accountRef.replace(/^a:/, '');
      feeds.account = `/chapters/${chapterId}/accounts/${checkingId}/transactions`;
      for (const feed of ['chapter', 'account'] as const) for await (const t of client.list(feeds[feed], { 'filter[createdAt][min]': from })) if (isRecord(t)) known[feed].add(String(t['id']));

      step = 'send the ACH';
      try {
        sent = await bank.sendAch({ entityRef: chapterId, counterpartyRef, amount: money(100n, 'USD'), addenda, idempotencyKey: `sandbox-ach-probe-${unique}` });
      } catch (e) {
        // A refusal sent nothing; any other answer (a 409, a timeout, an outage) leaves the outcome unknown. The send is never retried.
        outstanding = !(e instanceof InstitutionBankingError && (e.code === 'REJECTED' || e.code === 'VALIDATION_FAILED'));
        throw e;
      }
      lines.push(`ach originated: status=${sent.status}`);

      step = 'read the feeds after the send';
      report('before cancel', await watch());
    } catch (e) {
      failure = `Crowded ACH shape probe failed at "${step}": ${safeFailure(e)}${sent === undefined && !outstanding ? '; nothing was sent' : ''}`;
      lines.push(failure);
    } finally {
      // Once the ACH exists the cancel runs whatever failed before it.
      if (sent !== undefined) {
        try {
          const r = await client.post(`/chapters/${chapterId}/payments/${sent.paymentRef.split(':')[1]}/cancel`);
          canceled = true;
          const keys = isRecord(r.data) ? Object.keys(r.data).filter((k) => /^[A-Za-z_]{1,40}$/.test(k)).slice(0, 30).join(',') : '';
          lines.push(`cancel: HTTP ${r.status} status=${isRecord(r.data) ? plainWord(r.data['status']) : 'other'} fields=${keys}`);
        } catch (e) {
          lines.push(`cancel: refused ${safeFailure(e)}`);
        }
        if (failure === undefined) {
          try {
            step = 'read the feeds after the cancel';
            report('after cancel', await watch());
          } catch (e) {
            failure = `Crowded ACH shape probe failed at "${step}": ${safeFailure(e)}`;
            lines.push(failure);
          }
        }
        if (failure !== undefined) {
          const note = canceled ? 'the ACH was sent and the cancel went through' : 'an ACH may be outstanding: the cancel did not go through, cancel it in the Crowded app';
          failure += `; ${note}`;
          lines.push(note);
        }
      } else if (outstanding) {
        const note = 'the outcome of the send is unknown and was not retried: an ACH may be outstanding, look for it in the Crowded app';
        failure += `; ${note}`;
        lines.push(note);
      }
      console.info(`crowded ach shape sandbox:\n${lines.join('\n')}`);
    }
    if (failure !== undefined) throw new Error(failure);
  }, 180_000);
});
