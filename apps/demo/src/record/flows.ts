// Shared steps of the recorded walkthroughs (T-0920). Each recording is one harness page, recorded by the
// browser itself: a caption bar, the member app (T-0033) on the left, the simulator panel (the vendor's
// side and the clock) in the middle, and the admin console's Customer 360 (T-0919) on the right for the
// booked result. The console cannot be framed (it answers X-Frame-Options: DENY), so its pane is a
// capture of the real console page, taken by a second, unrecorded browser signed in as staff.
// Steps with no member screen are API calls shown as captions ("API: POST …"), never as screens.
//
// The institution variant (T-0927) puts the institution console (T-0608) in the left pane instead, with the
// member app on the right for what members see. That console answers X-Frame-Options: DENY too, and unlike the
// admin console it is the thing being driven, so a still would not do: the harness frames it through a local
// pass-through that drops that one header and changes nothing else. Recording only; the console keeps it.
import { rename } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Browser, type BrowserContext, type FrameLocator, type Page } from '@playwright/test';
import type { JWK } from 'jose';
import type { PasskeyAuthenticationOptions } from '@zuz/ports';
import { createClient } from '@zuz/sdk';
import { deviceIdOf, passkeyOf, PERSONAS } from '../personas.ts';
import { recordStaff } from './staff-api.ts';
import { passFirstRun } from './first-run.ts';
import { clockMoved } from './clock.ts';
import { DEFAULT_WHO, WHO_IDS, type WhoAnswers } from './who.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const OUT = path.resolve(here, '../../out');

export const URLS = {
  api: 'http://localhost:3000/v1',
  panel: 'http://localhost:4010',
  member: 'http://localhost:8081',
  console: 'http://localhost:3100',
  /** The institution console (T-0608), framed through `framable` in the institution harness. */
  institution: 'http://localhost:3200',
  /** The recording stack's readiness port (playwright.config.ts PORTS.ready). */
  stack: 'http://127.0.0.1:4099',
} as const;

const SIZE = { width: 1600, height: 900 };

/** "$1,234.50", "₪367.22", "−$3.00" → minor units. The money on a screen, as the ledger would count it. */
export function minorOf(text: string): bigint {
  const m = /([−-])?\s*[$₪]\s*([\d,]+)(?:\.(\d{2}))?/.exec(text);
  if (!m) throw new Error(`No amount in "${text}"`);
  const minor = BigInt(m[2]!.replace(/,/g, '')) * 100n + BigInt(m[3] ?? '0');
  return m[1] ? -minor : minor;
}

export type Balances = Record<'USD' | 'ILS', { available: bigint; holds: bigint }>;

export interface Recording {
  page: Page;
  member: FrameLocator;
  /** The institution console pane (T-0927); only in a recording opened with `institution: true`. */
  institution: FrameLocator;
  /** The caption bar: what the viewer is looking at, in words. */
  caption(text: string): Promise<void>;
  /** Customer 360 in the console, captured into the right pane; its balances as the console shows them. */
  console360(partyId: string, note: string): Promise<Balances>;
  /** The right pane as text, for a booked result read through the staff API (see `customerByApi`). */
  consoleText(title: string, lines: readonly string[]): Promise<void>;
  /** An admin console page, or the part `selector` names, captured into the right pane as Customer 360 is (T-0927). */
  adminPage(pathname: string, note: string, selector?: string): Promise<void>;
  /** Reloads the panel pane, so its clock shows the time the API now runs on. */
  refreshPanel(): Promise<void>;
  /** Closes the recording and names its video `REC-NN-<name>.webm` under out/. */
  finish(): Promise<string>;
}

const panes = {
  member: (persona: string, width = 'width:420px') => `<section style="${width}"><h2>Member app (T-0033)</h2><iframe id="member" src="${URLS.member}/?persona=${persona}"></iframe></section>`,
  panel: (width: string) => `<section style="${width}"><h2>Simulator panel: the vendor's side and the clock</h2><iframe id="panel" src="${URLS.panel}/"></iframe></section>`,
  console: (heading: string, width: string) => `<section style="${width}"><h2>${heading} <span id="note"></span></h2><div id="c360"><pre>Not read yet.</pre></div></section>`,
  /** T-0927: the institution console, framed through `framable`. */
  institution: (origin: string) => `<section style="width:600px"><h2>Institution console (T-0608)</h2><iframe id="institution" src="${origin}/sign-in"></iframe></section>`,
};

/**
 * Member app, panel, Customer 360; or, with an institution console origin, that console, the panel, the member app
 * (unless the recording has no member in it) and an admin capture.
 */
const harnessHtml = (title: string, persona: string, institution?: string, memberPane = true): string => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;background:#0f172a;color:#f8fafc;font:15px/1.4 system-ui,sans-serif;height:100vh;display:flex;flex-direction:column}
#cap{padding:10px 16px;min-height:52px;border-bottom:1px solid #334155}#cap b{color:#fbbf24;margin-right:8px}
main{flex:1;display:flex;gap:8px;padding:8px;min-height:0}section{display:flex;flex-direction:column;min-width:0}
h2{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8;margin:0 0 6px}
iframe,#c360{flex:1;border:0;border-radius:8px;background:#fff}#c360{overflow:auto;color:#0f172a;padding:0}
#c360 img{width:100%;display:block}#c360 pre{margin:12px;font:13px/1.5 ui-monospace,monospace;white-space:pre-wrap}</style></head>
<body><div id="cap"><b>${title}</b><span id="text">Starting…</span></div>
<main>${
  institution
    ? [panes.institution(institution), panes.panel('width:260px'), ...(memberPane ? [panes.member(persona, 'width:380px')] : []), panes.console('Admin console (T-0919)', 'flex:1')].join('\n')
    : [panes.member(persona), panes.panel('flex:1'), panes.console('Console · Customer 360 (T-0919)', 'width:560px')].join('\n')
}</main></body></html>`;

/**
 * A local pass-through to `target` that drops X-Frame-Options and nothing else, so the institution harness can
 * frame the institution console. The Host header passes unchanged, so the console's redirects and its server
 * actions' origin check see the pass-through's own address. WebSocket upgrades (the dev server's reload
 * channel) pass through as raw sockets.
 */
async function framable(target: string): Promise<{ origin: string; close(): Promise<void> }> {
  const up = new URL(target);
  const server = createServer((req, res) => {
    const forward = httpRequest({ host: up.hostname, port: up.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      const headers = { ...r.headers };
      delete headers['x-frame-options'];
      res.writeHead(r.statusCode ?? 502, headers);
      r.pipe(res);
    });
    forward.on('error', () => res.writeHead(502).end());
    req.pipe(forward);
  });
  server.on('upgrade', (req, socket, head) => {
    const upstream = connect(Number(up.port), up.hostname, () => {
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${Object.entries(req.headers).map(([k, v]) => `${k}: ${String(v)}`).join('\r\n')}\r\n\r\n`);
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  return {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/**
 * A staff browser (not recorded) signed in to the console as Sam Support with her seeded passkey (T-1489, T-1492): the development
 * sign-in page lists the staff personas (T-1491), and picking one signs the ceremony with that persona's passkey. The
 * console runs under `next dev`, which compiles each route on its first request; the very first sign-in of
 * a run can bounce between /auth/sign-in and the proxy while that happens, so each attempt is bounded and
 * the sign-in starts over, up to three times.
 */
async function staffConsole(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1200, height: 1400 }, locale: 'en-US' });
  const page = await context.newPage();
  for (let attempt = 1; ; attempt++) {
    try {
      await page.goto(URLS.console, { timeout: 90_000 });
      await page.getByTestId('persona-staff-support-1').click({ timeout: 60_000 });
      await page.waitForURL((u) => u.origin === URLS.console && !u.pathname.startsWith('/auth'), { timeout: 60_000 });
      return { context, page };
    } catch (e) {
      if (attempt === 3) throw e;
    }
  }
}

export async function openRecording(browser: Browser, rec: { id: string; name: string; title: string; persona: string; institution?: boolean; memberPane?: boolean }): Promise<Recording> {
  const context = await browser.newContext({ viewport: SIZE, recordVideo: { dir: path.join(OUT, 'raw'), size: SIZE }, locale: 'en-US', timezoneId: 'Asia/Jerusalem' });
  const framed = rec.institution ? await framable(URLS.institution) : undefined;
  // The console's dev server adds its own badge to every page; it is not part of the console, so the video leaves it out.
  if (framed) {
    await context.addInitScript((origin) => {
      if (location.origin !== origin) return;
      document.addEventListener('DOMContentLoaded', () => document.head.insertAdjacentHTML('beforeend', '<style>nextjs-portal{display:none!important}</style>'));
    }, framed.origin);
  }
  // A real local server, not page.route: Chromium counts an intercepted page as public, and its Private
  // Network Access checks then refuse to frame the apps on localhost.
  const html = harnessHtml(`${rec.id} ${rec.title}`, rec.persona, framed?.origin, rec.memberPane ?? true);
  const harness = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html));
  await new Promise<void>((resolve) => harness.listen(0, 'localhost', resolve));
  const page = await context.newPage();
  await page.goto(`http://localhost:${(harness.address() as AddressInfo).port}/rec`);
  // The admin console signs its own sign-in at real time and the API checks it at the shared clock (60 s old at most), so once an
  // earlier recording has moved the clock (REC-13 moves it a day) that sign-in is refused and the staff browser cannot be had. Such a
  // recording never needs it: `console360` then reads the staff API and `adminPage` says so (T-1673).
  const staff = clockMoved(await panel.now()) ? undefined : await staffConsole(browser);
  const setPane = (html: string, note: string) => page.evaluate(([h, n]) => {
    document.getElementById('c360')!.innerHTML = h!;
    document.getElementById('note')!.textContent = n!;
  }, [html, note]);
  return {
    page,
    member: page.frameLocator('#member'),
    institution: page.frameLocator('#institution'),
    async caption(text) {
      await page.evaluate((t) => (document.getElementById('text')!.textContent = t), text);
      await page.waitForTimeout(1200); // long enough to read on the video
    },
    async console360(partyId, note) {
      // After a clock move the console's own staff sign-in, signed at real time, no longer reaches the API;
      // the booked result is then read through the staff API at the API's clock, and the pane says so.
      if (!staff || clockMoved(await panel.now())) {
        const { balances } = await customerByApi(partyId);
        const line = (c: 'USD' | 'ILS') => `${c}  available ${money(balances[c].available, c)}  holds ${money(balances[c].holds, c)}`;
        await setPane(`<pre>${['Customer 360 through the staff API (the clock was moved)', '', line('USD'), line('ILS')].join('\n')}</pre>`, `· ${note}`);
        await page.waitForTimeout(1500);
        return balances;
      }
      await staff.page.goto(`${URLS.console}/customers/${partyId}`);
      const card = staff.page.locator('.card', { has: staff.page.getByRole('heading', { name: 'Balances' }) });
      await card.waitFor();
      const rows = await card.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent ?? '')));
      const balances = Object.fromEntries(rows.map(([currency, available, holds]) => [currency, { available: minorOf(available!), holds: minorOf(holds!) }])) as Balances;
      const png = await staff.page.locator('main').screenshot();
      await setPane(`<img alt="Customer 360" src="data:image/png;base64,${png.toString('base64')}">`, `· ${note}`);
      await page.waitForTimeout(1500);
      return balances;
    },
    async consoleText(title, lines) {
      const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
      await setPane(`<pre>${esc([title, '', ...lines].join('\n'))}</pre>`, '· staff API');
      await page.waitForTimeout(1500);
    },
    async adminPage(pathname, note, selector = 'main') {
      if (!staff) throw new Error('adminPage needs the staff console, which cannot sign in once an earlier recording has moved the clock; read the page through the staff API');
      await staff.page.goto(`${URLS.console}${pathname}`);
      const png = await staff.page.locator(selector).first().screenshot();
      await setPane(`<img alt="Admin console" src="data:image/png;base64,${png.toString('base64')}">`, `· ${note}`);
      await page.waitForTimeout(1500);
    },
    async refreshPanel() {
      await page.frameLocator('#panel').locator('body').evaluate(() => location.reload());
    },
    async finish() {
      const video = page.video();
      await page.waitForTimeout(1500);
      await context.close();
      await staff?.context.close();
      await new Promise((resolve) => harness.close(resolve));
      await framed?.close();
      if (!video) throw new Error('No video was recorded');
      const target = path.join(OUT, `${rec.id}-${rec.name}.webm`);
      await rename(await video.path(), target);
      return target;
    },
  };
}

/**
 * The institution console pane signs in as a staff persona (T-0927), with the seeded passkey its local sign-in
 * offers, signing out whoever was there first, and waits for the dashboard.
 */
export async function signInInstitution(rec: Recording, persona: string): Promise<void> {
  const signOut = rec.institution.getByTestId('sign-out');
  const pick = rec.institution.getByTestId(`persona-${persona}`);
  // Under `next dev` a page can come up blank while a route compiles under load; open it again, up to three times.
  for (let attempt = 1; ; attempt++) {
    await openInstitution(rec, '/');
    try {
      await expect(signOut.or(pick)).toBeVisible({ timeout: 60_000 });
      break;
    } catch (e) {
      if (attempt === 3) throw e;
    }
  }
  if (await signOut.isVisible()) await signOut.click();
  await pick.click({ timeout: 120_000 });
  try {
    await rec.institution.getByTestId('dashboard').waitFor({ timeout: 120_000 });
  } catch {
    throw new Error(`${persona} did not reach the dashboard; the institution pane reads: ${(await rec.institution.locator('body').innerText()).slice(0, 400)}`);
  }
}

/**
 * Opens a page of the institution console in its pane, by address; the session cookies stay. Returns once the
 * new document is there: the old one is marked first, so a click cannot land on the page being left (a click on
 * the old sign-in page loses its sign-in to the navigation).
 */
export async function openInstitution(rec: Recording, pathname: string): Promise<void> {
  await rec.institution.locator('body').evaluate((b) => b.setAttribute('data-leaving', '1')).catch(() => undefined);
  await rec.page.evaluate((to) => {
    const f = document.getElementById('institution') as HTMLIFrameElement;
    f.src = new URL(to, f.src).href;
  }, pathname);
  await rec.institution.locator('body:not([data-leaving])').waitFor({ timeout: 120_000 });
}

/**
 * Fills a form's fields by test id once React has hydrated them, and returns once they still hold their values a
 * moment later. Under `next dev` a page can render well before it hydrates, and hydration resets what was typed
 * into a field before it (T-0923). React marks each element it hydrates with a `__reactProps$…` key.
 */
export async function fillSteady(frame: FrameLocator, fields: Readonly<Record<string, string>>): Promise<void> {
  for (const id of Object.keys(fields)) {
    await expect.poll(() => frame.getByTestId(id).evaluate((el) => Object.keys(el).some((k) => k.startsWith('__reactProps'))), { timeout: 120_000 }).toBe(true);
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    for (const [id, value] of Object.entries(fields)) await frame.getByTestId(id).fill(value);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const held = await Promise.all(Object.entries(fields).map(async ([id, value]) => (await frame.getByTestId(id).inputValue()) === value));
    if (held.every(Boolean)) return;
  }
  throw new Error(`The form would not keep its values: ${Object.keys(fields).join(', ')}`);
}

/**
 * Signs the persona in to the member app with its seeded passkey and waits for Home. Every recording opens a fresh
 * browser context, so each persona's first sign-in there shows "What do you want to do today?" (T-1113, once per
 * persona per device); `passFirstRun` skips it with its own button, as a member does.
 */
export async function signInMember(rec: Recording): Promise<void> {
  await rec.member.getByText('Sign in with passkey').click();
  await passFirstRun(rec.member, { log: (line) => console.log(line) });
}

/**
 * Back to Home the way the member would, with the back button, never past the app's own first page: the
 * frame shares its session history with the harness page, so one back too many leaves the harness itself.
 */
export async function backToHome(rec: Recording): Promise<void> {
  const frame = rec.page.frameLocator('#member').locator('body');
  const home = rec.member.getByTestId('home-purse-USD');
  for (let i = 0; i < 4 && !(await home.isVisible()); i++) {
    const at = await frame.evaluate(() => location.pathname);
    if (at === '/' || at === '/home') break;
    await frame.evaluate(() => history.back());
    await rec.page.waitForTimeout(800);
  }
  try {
    await home.waitFor({ timeout: 30_000 });
  } catch {
    throw new Error(`Home did not show; the member app reads: ${(await frame.innerText()).slice(0, 400)}`);
  }
}

/**
 * The member opens the app again, as days later: the pane reloads from its first address. Used after the
 * clock moves, when the token the app holds was issued at the old clock and the app, judging expiry by
 * the browser's real clock, would not know to refresh it. Signs in again if the app asks.
 */
export async function reopenMember(rec: Recording): Promise<void> {
  // Mark the page being left, so the old Home is not taken for the reopened one (T-0923).
  await rec.member.locator('body').evaluate((b) => b.setAttribute('data-leaving', '1')).catch(() => undefined);
  await rec.page.evaluate(() => {
    const f = document.getElementById('member') as HTMLIFrameElement;
    f.src = f.getAttribute('src')!;
  });
  await rec.member.locator('body:not([data-leaving])').waitFor({ timeout: 60_000 });
  const signIn = rec.member.getByText('Sign in with passkey');
  const home = rec.member.getByTestId('home-purse-USD');
  await expect(signIn.or(home)).toBeVisible({ timeout: 60_000 });
  if (await signIn.isVisible()) await signInMember(rec);
}

/**
 * The member pane signs in as another persona, as a second phone would: the pane reloads with the persona
 * picked, and the session (in memory) starts empty.
 */
export async function switchMember(rec: Recording, persona: string): Promise<void> {
  await rec.page.evaluate((src) => ((document.getElementById('member') as HTMLIFrameElement).src = src), `${URLS.member}/?persona=${persona}`);
  await rec.member.getByText('Sign in with passkey').waitFor({ timeout: 60_000 });
  await signInMember(rec);
}

/**
 * Opens a screen of the member app by its address, inside the app (no reload, so the session stays), for a
 * screen that nothing links to yet. Captions say so.
 */
export async function openPath(rec: Recording, pathname: string): Promise<void> {
  await rec.page.frameLocator('#member').locator('body').evaluate((_b, to) => {
    history.pushState({}, '', to);
    dispatchEvent(new PopStateEvent('popstate', { state: {} }));
  }, pathname);
}

/**
 * The send wizard's "Who is this for?" screen (T-1185, T-1186), which follows the recipient step while `phase1.sendWizard` and
 * `phase1.recipientContext` are on (T-1666): the recipient's name, what they are, their connection to Israel, the basis and the
 * organization, each with the screen's own control, then Next. The five answers are the sender's statement, fictional here.
 */
export async function answerWho(rec: Recording, name: string, answers: Partial<Omit<WhoAnswers, 'name'>> = {}): Promise<void> {
  const a = { ...DEFAULT_WHO, ...answers, name };
  await rec.member.getByTestId(WHO_IDS.screen).waitFor({ timeout: 60_000 });
  await fillSteady(rec.page.frameLocator('#member'), { [WHO_IDS.name]: a.name, [WHO_IDS.connection]: a.connection });
  await rec.member.getByTestId(WHO_IDS.category(a.category)).click();
  await rec.member.getByTestId(WHO_IDS.basis(a.basis)).click();
  // The organization list loads from the API; the only entry is preselected and still shown, so clicking it is the same answer.
  await rec.member.getByTestId(WHO_IDS.organization(a.organizationId)).click({ timeout: 60_000 });
  await expect(rec.member.getByTestId(WHO_IDS.next)).toBeEnabled({ timeout: 30_000 });
  await rec.member.getByTestId(WHO_IDS.next).click();
}

/** M13 → (who) → M14 → M15 from Home: the recipient's member id, the wizard's answers, the purse, the amount, up to the confirm sheet. */
export async function sendFromHome(rec: Recording, to: string, currency: 'USD' | 'ILS', amount: string, recipientName = 'Demo recipient'): Promise<void> {
  await rec.member.getByTestId('home-quick-send').click();
  await rec.member.getByTestId('recipient-input').fill(to);
  await rec.member.getByTestId('recipient-continue').click();
  await answerWho(rec, recipientName);
  await rec.member.getByTestId(`amount-purse-${currency}`).click();
  await rec.member.getByTestId('amount-input').fill(amount);
  await rec.member.getByTestId('amount-continue').click();
  await rec.member.getByTestId('screen-pay-confirm').waitFor();
}

/** The purse's available balance on the member app's Home, in minor units. */
export async function homeAvailable(rec: Recording, currency: 'USD' | 'ILS'): Promise<bigint> {
  const text = await rec.member.getByTestId(`home-purse-${currency}`).innerText();
  return minorOf(text);
}

// ---- the panel: the vendor's side and the clock ----

async function panelPost(pathname: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${URLS.panel}${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json()) as { ok?: boolean; error?: string };
  if (!res.ok) throw new Error(`Panel ${pathname} answered ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

export const panel = {
  /** Moves the one clock the API, the jobs and the simulators share. */
  advance: (ms: number) => panelPost('/clock/advance', { ms }) as Promise<{ now: string }>,
  /** Runs a job now, on that clock, instead of waiting for its timer. */
  runJob: (name: string) => panelPost(`/jobs/${name}/run`, {}),
  hook: (capability: string, hook: string, args: Record<string, string>) => panelPost(`/ports/${capability}/hooks/${hook}`, args) as Promise<{ ok: boolean; result: unknown }>,
  /** The API's clock, read from the panel. */
  now: async () => new Date(((await (await fetch(`${URLS.panel}/health`)).json()) as { clock: string }).clock),
};

/**
 * A tap at a till, from the vendor's side: the panel's card-issuing hook builds the processor's signed JIT
 * request for the member's card, and it is delivered to the API as the processor would deliver it.
 */
export async function cardSpend(partyId: string, amountMinor: bigint): Promise<{ result: string; reason?: string }> {
  const card = (await (await fetch(`${URLS.stack}/?cardOf=${partyId}`)).json()) as { processorCardId?: string };
  if (!card.processorCardId) throw new Error(`No active card for ${partyId}`);
  const signed = (await panel.hook('card-issuing', 'authorize', { cardId: card.processorCardId, amountMinor: amountMinor.toString(), mcc: '5814' })).result as { headers: Record<string, string>; rawBody: string };
  const res = await fetch(`${URLS.api}/jit/card-authorizations`, { method: 'POST', headers: { 'content-type': 'application/json', ...signed.headers }, body: signed.rawBody });
  const decision = (await res.json()) as { result: string; reason?: string };
  if (!res.ok) throw new Error(`JIT answered ${res.status}: ${JSON.stringify(decision)}`);
  return decision;
}

// ---- the staff API, for steps with no screen and reads after the clock moved ----

/**
 * Calls the admin API as real staff (T-1657): the persona signs in with its seeded passkey at the API's clock (the panel's), its token
 * carries the account's and the session's ids, and a guarded call steps up. The key is the run's own (playwright.config.ts). A rejected
 * call throws `<METHOD> <path> answered <status>: <code>`.
 */
let staffCaller: ReturnType<typeof recordStaff> | undefined;
export async function staffApi<T>(method: string, pathname: string, opts: { subject?: string; body?: unknown; key?: string } = {}): Promise<T> {
  staffCaller ??= recordStaff({ apiUrl: URLS.api, key: { jwk: JSON.parse(recordEnv('RECORD_STAFF_KEY')) as JWK, kid: recordEnv('RECORD_STAFF_KID') }, apiNow: () => panel.now() });
  return staffCaller.call<T>(method, pathname, { persona: opts.subject ?? 'staff-support-1', ...(opts.body !== undefined ? { body: opts.body } : {}), ...(opts.key ? { key: opts.key } : {}) });
}

/** A value playwright.config.ts put in the environment for this run; missing means the config did not run. */
function recordEnv(name: 'RECORD_STAFF_KEY' | 'RECORD_STAFF_KID'): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: run the recordings through playwright.config.ts`);
  return v;
}

/** A persona's party id, found the way support finds a member: by their phone number. */
export async function partyByPhone(phone: string): Promise<string> {
  const r = await staffApi<{ items: { partyId: string }[] }>('GET', `/admin/customers?q=${encodeURIComponent(phone)}`);
  expect(r.items).toHaveLength(1);
  return r.items[0]!.partyId;
}

/** Customer 360 through the staff API: the purses as the ledger holds them. */
export async function customerByApi(partyId: string): Promise<{ balances: Balances; cards: { id: string; last4: string; status: string }[] }> {
  const c = await staffApi<{ purses: { currency: 'USD' | 'ILS'; available: { minor: string }; holds: { minor: string } }[]; cards: { id: string; last4: string; status: string }[] }>('GET', `/admin/customers/${partyId}`);
  return { balances: Object.fromEntries(c.purses.map((p) => [p.currency, { available: BigInt(p.available.minor), holds: BigInt(p.holds.minor) }])) as Balances, cards: c.cards };
}

/** "$1,234.50" for a caption, from minor units. */
export const usd = (minor: bigint): string => money(minor, 'USD');

/** "₪1,234.50" or "$1,234.50" (negative with U+2212), from minor units. */
export function money(minor: bigint, currency: 'USD' | 'ILS'): string {
  const abs = minor < 0n ? -minor : minor;
  return `${minor < 0n ? '−' : ''}${currency === 'USD' ? '$' : '₪'}${(abs / 100n).toLocaleString('en-US')}.${(abs % 100n).toString().padStart(2, '0')}`;
}

/**
 * What an assistant's `propose_p2p` tool call does, run by the recording stack (stack.ts): a connected
 * assistant's grant for the member, then a pending intent through the intents service. The MCP gateway is
 * not mounted in the running API yet, so no assistant can reach it over HTTP; captions say so.
 */
export async function assistantPropose(input: { partyId: string; toPartyId: string; amount: { minor: string; currency: 'USD' | 'ILS' }; note?: string }): Promise<{ intentId: string; assistant: string }> {
  const res = await fetch(`${URLS.stack}/propose`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
  const json = (await res.json()) as { intentId?: string; assistant?: string; error?: string };
  if (!res.ok || !json.intentId) throw new Error(`The stack's propose answered ${res.status}: ${JSON.stringify(json)}`);
  return { intentId: json.intentId, assistant: json.assistant! };
}

/**
 * A persona's own API client, signed in with their seeded passkey, for a member step that has no screen (T-0923:
 * paying a fee item, which Tab 2 gives no member screen). Each money call gets a fresh passkey step-up, as the
 * app would ask for one. Captions say these are API calls. The passkey's counter follows the wall clock, so the
 * app and this client can both use it.
 */
export async function memberApi(key: string): Promise<ReturnType<typeof createClient>> {
  const persona = PERSONAS.find((p) => p.key === key);
  if (!persona) throw new Error(`No persona ${key}`);
  const wire = (r: object) => r as Record<string, never>;
  const anon = createClient({ baseUrl: URLS.api });
  const deviceId = deviceIdOf(persona);
  const { options } = await anon.post('/auth/passkeys/authenticate', { body: { deviceId } });
  const { tokens } = await anon.post('/auth/passkeys/authenticate', { body: { deviceId, response: wire(await (await passkeyOf(persona)).authenticate(options as unknown as PasskeyAuthenticationOptions)) } });
  if (!tokens) throw new Error(`${key} could not sign in`);
  const client: ReturnType<typeof createClient> = createClient({
    baseUrl: URLS.api,
    getAccessToken: () => tokens.accessToken,
    getStepUpToken: async () => {
      const begun = await client.post('/auth/step-up', { body: {} });
      const done = await client.post('/auth/step-up', { body: { response: wire(await (await passkeyOf(persona)).authenticate(begun.options as unknown as PasskeyAuthenticationOptions)) } });
      if (!done.stepUpToken) throw new Error(`Step-up for ${key} returned no token`);
      return done.stepUpToken;
    },
    newIdempotencyKey: () => `rec-${key}-${Date.now()}`,
  });
  return client;
}

/**
 * P07 as the web app offers it: one way to pay, the banking partner's payment page, which the member agrees to
 * before Add opens. The local stack does not serve that page, so a recording stops here, without pressing Add,
 * and puts the money in with `memberLoad`.
 */
export async function showPaymentPage(rec: Recording): Promise<void> {
  await expect(rec.member.getByTestId('fund-method-only')).toBeVisible();
  await expect(rec.member.getByTestId('fund-hosted-notice')).toBeVisible();
  const add = rec.member.getByTestId('fund-confirm');
  await expect(add).toBeDisabled();
  await rec.member.getByTestId('fund-hosted-consent').click();
  await expect(add).toBeEnabled();
}

/** Money put into the persona's own purse by API (`POST /loads`, their passkey), from the simulator's `pm_ok` source. */
export async function memberLoad(key: string, input: { memberPartyId: string; minor: bigint; currency: 'USD' | 'ILS'; method: 'card' | 'ach'; idempotencyKey: string; purseCurrency?: 'USD' | 'ILS'; quoteId?: string }) {
  const { minor, currency, idempotencyKey, ...rest } = input;
  const api = await memberApi(key);
  return api.post('/loads', { body: { ...rest, amount: { minor: minor.toString(), currency }, paymentMethodId: 'pm_ok' }, idempotencyKey });
}

/** The vendor's id for a transfer (a payout at the rail, a load at the funding provider), for a panel hook (T-0927). */
export async function vendorIdOf(transferId: string): Promise<string> {
  const r = (await (await fetch(`${URLS.stack}/?vendorOf=${transferId}`)).json()) as { vendorId?: string };
  if (!r.vendorId) throw new Error(`No vendor id for ${transferId}`);
  return r.vendorId;
}

