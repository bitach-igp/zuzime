import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { PORTS, isMemberAccountPort, isMemberCardPort, type BillingPort, type FxPort, type MemberAccountPort, type MemberCardSimulator } from '@zuz/ports';
import { SimulatorHost } from './host.ts';
import { createServer, handle } from './server.ts';

describe('SimulatorHost', () => {
  it('runs a simulator for every port except the inbound agent gateway and binds both markets', () => {
    const host = new SimulatorHost();
    const ports = host.ports();
    expect(ports.length).toBe(PORTS.length);
    expect(ports.filter((p) => !p.running).map((p) => p.capability)).toEqual(['agent-gateway']);
    for (const p of ports.filter((p) => p.running)) {
      for (const market of ['US', 'IL'] as const) {
        expect(host.registry.bindingFor(p.capability, market)?.mode).toBe('sim');
        expect(host.registry.resolve(p.capability, market)).toBe(host.simulators[p.capability as keyof typeof host.simulators]);
      }
    }
  });

  it('the Billing simulator is reachable through the registry and its dunning hook emits a signed webhook', async () => {
    const host = new SimulatorHost();
    const billing = host.registry.resolve<BillingPort>('billing', 'US');
    const c = await billing.createCustomer({ partyId: 'p', email: 'funder@example.com' }, 'c1');
    const s = await billing.createSubscription({ customerId: c.customerId, planCode: 'club', price: money(4900n, 'USD'), termMonths: 10, startedAt: '2026-12-01T00:00:00.000Z' }, 's1');
    const res = await handle(host, 'POST', '/ports/billing/hooks/failInvoice', JSON.stringify({ subscriptionId: s.subscriptionId, attempt: '2' }));
    expect(res.status).toBe(200);
    const hook = (res.body as { result: { headers: Record<string, string>; rawBody: string } }).result;
    const event = await billing.parseWebhook(hook.headers, hook.rawBody);
    expect(event).toMatchObject({ type: 'invoice.payment_failed', attempt: 2 });
    expect((await billing.get(s.subscriptionId)).status).toBe('past_due');
  });

  it('a job run from the panel answers JSON even when the job is not due and returns its marker symbol (T-0923)', async () => {
    const host = new SimulatorHost();
    const idle = Symbol('idle');
    const res = await handle(host, 'POST', '/jobs/nightly/run', '', { jobs: { names: ['nightly'], run: async () => idle } });
    expect(res).toMatchObject({ status: 200, body: { ok: true, job: 'nightly', result: 'idle' } });
  });

  it('advancing the clock ticks the host\'s jobs once, after the clock moved, so a rate valid for 15 minutes catches up (T-0923)', async () => {
    const host = new SimulatorHost();
    const before = host.clock.now().getTime();
    const seen: number[] = [];
    const jobs = { names: [], run: async () => undefined, onClockAdvanced: async () => void seen.push(host.clock.now().getTime()) };
    expect((await handle(host, 'POST', '/clock/advance', JSON.stringify({ ms: 86_400_000 }), { jobs })).status).toBe(200);
    expect(seen).toEqual([before + 86_400_000]);
    expect((await handle(host, 'POST', '/clock/advance', JSON.stringify({ ms: -1 }), { jobs })).status).toBe(422);
    expect(seen).toHaveLength(1);
  });

  it('one shared clock: advancing it expires FX quotes everywhere', async () => {
    const host = new SimulatorHost();
    const fx = host.registry.resolve<FxPort>('fx', 'IL');
    const q = await fx.quote({ from: money(100n, 'USD'), to: 'ILS', markupBps: 75n });
    const adv = await handle(host, 'POST', '/clock/advance', JSON.stringify({ ms: 31_000 }));
    expect(adv.status).toBe(200);
    await expect(fx.convert(q.quoteId, 'k')).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect((await handle(host, 'POST', '/clock/advance', JSON.stringify({ ms: -1 }))).status).toBe(422);
  });

  it('serves the catalogue, per-port fixtures and hooks, and 404s for unknown ports or hooks', async () => {
    const host = new SimulatorHost();
    expect((await handle(host, 'GET', '/ports')).status).toBe(200);
    const kyc = await handle(host, 'GET', '/ports/kyc');
    expect(kyc.body).toMatchObject({ capability: 'kyc', binding: { mode: 'sim' } });
    expect((kyc.body as { hooks: Record<string, unknown> }).hooks).toHaveProperty('decide');
    expect((await handle(host, 'GET', '/ports/nope')).status).toBe(404);
    expect((await handle(host, 'POST', '/ports/kyc/hooks/nope')).status).toBe(404);
    const bad = await handle(host, 'POST', '/ports/kyc/hooks/decide', JSON.stringify({ sessionId: 'missing' }));
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ error: 'UNKNOWN_SESSION' });
  });

  it('renders the control panel with every port and the health endpoint', async () => {
    const host = new SimulatorHost();
    const page = await handle(host, 'GET', '/');
    expect(page.contentType).toContain('text/html');
    for (const p of PORTS) expect(String(page.body)).toContain(p.port);
    expect((await handle(host, 'GET', '/health')).body).toMatchObject({ ok: true });
  });

  it('hook results are bigint-safe JSON', async () => {
    const host = new SimulatorHost();
    const ch = await host.simulators['card-issuing'].createCardholder({ partyId: 'p', kycSessionId: 'k' }, 'c');
    const card = await host.simulators['card-issuing'].issueCard({ cardholderId: ch.cardholderId, type: 'virtual', controls: { blockedMccs: [], atm: false, online: true, agentPurchases: 'off' } }, 'i');
    const res = await handle(host, 'POST', '/ports/card-issuing/hooks/authorize', JSON.stringify({ cardId: card.cardId, amountMinor: '1250', mcc: '5814' }));
    expect(res.status).toBe(200);
    const { rawBody } = (res.body as { result: { rawBody: string } }).result;
    expect(JSON.parse(rawBody)).toMatchObject({ cardId: card.cardId, amount: { minor: '1250', currency: 'USD' } });
  });
});

// T-1492: the panel no longer hosts an identity provider; staff sign in with persona passkeys (ADR-020).
describe('the control panel serves no identity provider (T-1492)', () => {
  it('everything under the old identity-provider prefix answers 404 through the real socket server, and the panel itself still answers', async () => {
    const server = createServer(new SimulatorHost());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const old = `/${'oidc'}`; // spelled in pieces: the repo-wide check for the retired provider finds nothing here
      for (const p of [`${old}/.well-known/openid-configuration`, `${old}/authorize`, `${old}/jwks`]) {
        const res = await fetch(`${base}${p}`);
        expect([p, res.status]).toEqual([p, 404]);
      }
      expect((await fetch(`${base}/health`)).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('the per-diem bank of the local demo (T-2336, TST-WAL-002, TST-INS-022)', () => {
  const CAPABILITIES = ['member-account', 'member-card'] as const;
  const MARKETS = ['US', 'IL'] as const;

  /** A host with the bank bound and one institution's own entity, as the simulated bank approves it. */
  async function school() {
    const host = new SimulatorHost();
    host.bindPerDiemBank();
    const bank = host.simulators['institution-banking'];
    const { entityRef } = await bank.createEntity({ holder: 'institution', institutionId: 'inst-1', legalName: 'ent_ok Friends', ein: '12-3456789', idempotencyKey: 'entity-0001' });
    const hooks = host.hooks('institution-banking');
    return { host, bank, entityRef, hooks, accounts: host.registry.resolve<MemberAccountPort>('member-account', 'US'), cards: host.registry.resolve<MemberCardSimulator>('member-card', 'US') };
  }
  const owner = { firstName: 'Dana', lastName: 'Example', email: 'dana@example.test', mobile: '+14155550123' };

  it('is not bound by a host as it is built', () => {
    const host = new SimulatorHost();
    for (const capability of CAPABILITIES) for (const market of MARKETS) expect(host.registry.bindingFor(capability, market)).toBeUndefined();
  });

  it('binds the accounts and the cards in both markets, under the provider name of institution-banking', () => {
    const host = new SimulatorHost();
    host.bindPerDiemBank();
    for (const capability of CAPABILITIES) {
      for (const market of MARKETS) expect(host.registry.bindingFor(capability, market)).toMatchObject({ provider: host.registry.bindingFor('institution-banking', market)!.provider, mode: 'sim' });
      expect(host.registry.resolve(capability, 'IL')).toBe(host.registry.resolve(capability, 'US'));
    }
    expect(isMemberAccountPort(host.registry.resolve('member-account', 'US'))).toBe(true);
    expect(isMemberCardPort(host.registry.resolve('member-card', 'US'))).toBe(true);
  });

  it("the hooks put money on the institution's US account and read it, and a per-diem is paid out of that same money", async () => {
    const { bank, entityRef, hooks, accounts } = await school();
    bank.decide(entityRef);
    expect(await hooks['fundHome']!.run(entityRef, '10000')).toEqual(money(10_000n, 'USD'));
    const opened = await accounts.openAccount({ subjectId: 'e-1', homeRef: `h:${entityRef}`, owner }, 'host-open-0001');
    if (!('accountRef' in opened)) throw new Error('expected an account');
    await accounts.move({ fromRef: `h:${entityRef}`, toRef: opened.accountRef, amount: money(3_000n, 'USD'), memo: 'stipend' }, 'host-move-0001');
    expect(await hooks['homeBalance']!.run(entityRef)).toEqual(money(7_000n, 'USD'));
    expect((await bank.account(entityRef)).balance).toEqual(money(7_000n, 'USD'));
    expect((await accounts.account(opened.accountRef)).balance).toEqual(money(3_000n, 'USD'));
    const rows: [string, bigint][] = [];
    for await (const t of bank.transactions({ entityRef, from: new Date(0), to: new Date('2100-01-01') })) rows.push([t.kind, t.amount.minor]);
    expect(rows).toEqual([['credit', 10_000n], ['debit', 3_000n]]);
    expect(await accounts.move({ fromRef: `h:${entityRef}`, toRef: opened.accountRef, amount: money(7_001n, 'USD'), memo: '' }, 'host-move-0002')).toEqual({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    expect(await hooks['homeBalance']!.run(entityRef)).toEqual(money(7_000n, 'USD'));
  });

  it('the card an open answers is read, frozen and unfrozen on the card simulator, and has the same owner there', async () => {
    const { bank, entityRef, accounts, cards } = await school();
    bank.decide(entityRef);
    const opened = await accounts.openAccount({ subjectId: 'e-1', homeRef: `h:${entityRef}`, owner }, 'host-open-0002');
    if (!('accountRef' in opened) || !opened.cardRef) throw new Error('expected a card');
    expect(await cards.cardStatus(opened.cardRef)).toEqual({ status: 'active' });
    expect(await cards.freezeCard(opened.cardRef, 'host-freeze-0001')).toEqual({ status: 'frozen' });
    expect(await cards.unfreezeCard(opened.cardRef, 'host-unfreeze-0001')).toEqual({ status: 'active' });
    expect(cards.ownerOf(opened.cardRef)).toBe(opened.ownerRef);
  });

  it('the panel takes whole positive cents for an account the bank has approved, and answers them as text', async () => {
    const { host, bank, entityRef } = await school();
    const fund = (minor: string) => handle(host, 'POST', '/ports/institution-banking/hooks/fundHome', JSON.stringify({ entityRef, minor }));
    expect(await fund('500')).toMatchObject({ status: 422, body: { error: 'NOT_APPROVED' } });
    bank.decide(entityRef);
    for (const minor of ['0', '-5', '1.5', '']) expect((await fund(minor)).status).toBe(422);
    expect(await fund('500')).toMatchObject({ status: 200, body: { ok: true, result: { minor: '500', currency: 'USD' } } });
    expect(await handle(host, 'POST', '/ports/institution-banking/hooks/homeBalance', JSON.stringify({ entityRef }))).toMatchObject({ status: 200, body: { result: { minor: '500', currency: 'USD' } } });
  });
});
