// Control panel over the simulator host (T-0009). Plain node:http, JSON in and out, plus one HTML
// page. Local and preview only: the host never runs in staging or prod (config refuses `sim` there).
import http from 'node:http';
import type { SimulatorHost} from './host.ts';
import { type Simulators } from './host.ts';
import { assistantRoute, type DemoAssistant } from './assistant.ts';
import type { CrowdedHttpSimulator } from './crowded-http.ts';

type Json = Record<string, unknown> | unknown[] | string | number | boolean | null;

export interface PanelResponse {
  status: number;
  body: Json;
  contentType?: string;
  headers?: Record<string, string>;
}

/** The jobs of the process hosting the panel (the demo, T-0031), so a recording can run one now (T-0920). */
export interface PanelJobs {
  names: readonly string[];
  run(name: string): Promise<unknown>;
  /** After the clock moves (T-0923): the host's jobs tick once, as its timers would on their next cycle. Never throws. */
  onClockAdvanced?(): Promise<void>;
}

/** What the socket binding adds: the request's headers and the host's jobs (T-0920). */
export interface PanelContext {
  headers?: Readonly<Record<string, string | string[] | undefined>>;
  jobs?: PanelJobs | undefined;
  /** The demo assistant (T-1017), an OAuth client of the API's authorization server. */
  assistant?: DemoAssistant | undefined;
  /** Crowded's API over HTTP under /crowded/api/v1, and its control hooks under /crowded/control (T-0660). */
  crowded?: CrowdedHttpSimulator | undefined;
}

const json = (status: number, body: Json): PanelResponse => ({ status, body });

/** Pure request handler so tests can drive it without sockets. */
export async function handle(host: SimulatorHost, method: string, url: string, rawBody = '', ctx: PanelContext = {}): Promise<PanelResponse> {
  const u = new URL(url, 'http://sim.local');
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts[0] === 'assistant' && ctx.assistant) {
    const r = await assistantRoute(ctx.assistant, method, u.pathname.slice('/assistant'.length), u.searchParams);
    if (r) return { status: r.status, body: r.body as Json, ...(r.contentType ? { contentType: r.contentType } : {}), ...(r.headers ? { headers: r.headers } : {}) };
  }
  // Crowded's API and its control hooks (T-0660). Before the JSON parse below: the route reads its own body and answers 400 for one that is not JSON.
  if (parts[0] === 'crowded' && ctx.crowded) {
    return ctx.crowded.route({ method, path: u.pathname.slice('/crowded'.length), search: u.search, headers: ctx.headers ?? {}, rawBody });
  }
  const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

  if (method === 'GET' && parts.length === 0) return { status: 200, body: panelHtml(host, ctx.crowded), contentType: 'text/html; charset=utf-8' };
  if (method === 'GET' && parts[0] === 'health') return json(200, { ok: true, clock: host.clock.now().toISOString(), startedAt: host.startedAt });
  if (method === 'GET' && parts[0] === 'ports' && parts.length === 1) return json(200, host.ports());
  if (parts[0] === 'ports' && parts[1]) {
    const capability = parts[1] as keyof Simulators;
    if (!(capability in host.simulators)) return json(404, { error: 'unknown_port', capability });
    if (method === 'GET' && parts.length === 2) {
      const hooks = Object.fromEntries(Object.entries(host.hooks(capability)).map(([n, h]) => [n, { describe: h.describe, args: h.args }]));
      // Provider and mode only: a binding can carry its webhook secrets (T-0771), and this response goes to the panel and to whoever reaches it.
      const bound = host.registry.bindingFor(capability, 'IL');
      return json(200, { capability, fixtures: host.fixtures(capability), hooks, binding: bound ? { provider: bound.provider, mode: bound.mode } : null });
    }
    if (method === 'POST' && parts[2] === 'hooks' && parts[3]) {
      const hook = host.hooks(capability)[parts[3]];
      if (!hook) return json(404, { error: 'unknown_hook', hook: parts[3] });
      try {
        const args = hook.args.map((a) => String(body[a] ?? ''));
        const result = await hook.run(...args);
        return json(200, { ok: true, result: serialisable(result) });
      } catch (e) {
        const err = e as Error & { code?: string };
        return json(422, { ok: false, error: err.code ?? err.name, detail: err.message });
      }
    }
  }
  // A job the hosting process runs on a timer, run now: the clock moves days in a click, the timers do not.
  if (method === 'POST' && parts[0] === 'jobs' && parts[1] && parts[2] === 'run' && ctx.jobs) {
    if (!ctx.jobs.names.includes(parts[1])) return json(404, { error: 'unknown_job', job: parts[1] });
    return json(200, { ok: true, job: parts[1], result: serialisable(await ctx.jobs.run(parts[1])) });
  }
  if (method === 'POST' && parts[0] === 'clock' && parts[1] === 'advance') {
    try {
      const now = host.advanceClock(Number(body['ms']));
      // The clock jumps days, the timers run on real time: without this, a rate published for the next 15
      // minutes reads as stale until the next real tick, and every quote after the jump refuses.
      await ctx.jobs?.onClockAdvanced?.();
      return json(200, { now });
    } catch (e) {
      return json(422, { error: (e as Error).message });
    }
  }
  return json(404, { error: 'not_found' });
}

export function createServer(host: SimulatorHost, opts: { jobs?: PanelJobs; assistant?: DemoAssistant; crowded?: CrowdedHttpSimulator } = {}): http.Server {
  return http.createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    let out: PanelResponse;
    try {
      out = await handle(host, req.method ?? 'GET', req.url ?? '/', raw, { headers: req.headers, jobs: opts.jobs, assistant: opts.assistant, crowded: opts.crowded });
    } catch (e) {
      out = json(400, { error: 'bad_request', detail: (e as Error).message });
    }
    res.writeHead(out.status, { 'content-type': out.contentType ?? 'application/json; charset=utf-8', 'cache-control': 'no-store', ...out.headers });
    res.end(out.contentType ? String(out.body) : JSON.stringify(out.body));
  });
}

/**
 * bigint-safe JSON for hook and job results (Money.minor is a bigint). A symbol, such as a daily job's "not due
 * yet" marker, goes out as its description; JSON has no symbol (T-0923).
 */
function serialisable(v: unknown): Json {
  return JSON.parse(JSON.stringify(v ?? null, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : typeof x === 'symbol' ? (x.description ?? 'symbol') : x))) as Json;
}

function panelHtml(host: SimulatorHost, crowded?: CrowdedHttpSimulator): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  // Crowded's control hooks (T-0660) post to /crowded/control/<name>; the form carries its own URL, the port hooks build theirs from data-cap.
  const crowdedSection = crowded
    ? `<h2>Crowded over HTTP</h2><p>API at <code>/crowded/api/v1</code>. Webhook batches go to the URLs registered with <code>node tools/crowded-webhooks.mjs create --simulator</code>.</p>${crowded
        .controls()
        .map((c) => `<form data-url="/crowded/control/${c.name}"><strong>${esc(c.name)}</strong> <small>${esc(c.describe)}</small><br>${c.args.map((a) => `<input name="${a}" placeholder="${a}">`).join(' ')}<button>run</button><pre></pre></form>`)
        .join('')}`
    : '';
  const rows = host
    .ports()
    .map((p) => {
      if (!p.running) return `<tr><td>${esc(p.port)}</td><td colspan="3"><em>${p.capability === 'agent-gateway' ? 'inbound; served by the API' : 'no simulator'}</em></td></tr>`;
      const cap = p.capability as keyof Simulators;
      const fixtures = host.fixtures(cap).map((f) => `<li><code>${esc(f.trigger)}</code> → ${esc(f.effect)}</li>`).join('');
      const hooks = Object.entries(host.hooks(cap))
        .map(([name, h]) => `<form data-cap="${cap}" data-hook="${name}"><strong>${name}</strong> <small>${esc(h.describe)}</small><br>${h.args.map((a) => `<input name="${a}" placeholder="${a}">`).join(' ')}<button>run</button><pre></pre></form>`)
        .join('');
      return `<tr><td>${esc(p.port)}</td><td>${p.flags.map(esc).join('<br>')}</td><td><ul>${fixtures}</ul></td><td>${hooks || '<em>none</em>'}</td></tr>`;
    })
    .join('\n');
  return `<!doctype html><meta charset="utf-8"><title>Zuz simulators</title>
<style>body{font:14px system-ui;margin:24px;color:#14233B;background:#FBF8F3}table{border-collapse:collapse;width:100%}td,th{border:1px solid #E3DCD0;padding:8px;vertical-align:top}code{background:#F3EEE5;padding:1px 4px;border-radius:4px}pre{margin:4px 0 0;white-space:pre-wrap;color:#56627A}input{width:9em}button{margin-left:4px}</style>
<h1>Simulators <small id="clock">${esc(host.clock.now().toISOString())}</small></h1>
<p>Every provider port, bound in <code>sim</code> mode for US and IL. Fixtures are deterministic inputs; hooks drive webhooks and decisions.
<button id="adv" data-ms="60000">+1 min</button> <button id="adv2" data-ms="86400000">+1 day</button></p>
<table><tr><th>Port</th><th>Flags</th><th>Fixtures</th><th>Hooks</th></tr>${rows}</table>
${crowdedSection}
<script>
for (const f of document.querySelectorAll('form')) f.addEventListener('submit', async (e) => { e.preventDefault(); const body = Object.fromEntries(new FormData(f)); const r = await fetch(f.dataset.url || '/ports/' + f.dataset.cap + '/hooks/' + f.dataset.hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); f.querySelector('pre').textContent = JSON.stringify(await r.json(), null, 2); });
for (const b of [document.getElementById('adv'), document.getElementById('adv2')]) b.addEventListener('click', async () => { const r = await fetch('/clock/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ms: Number(b.dataset.ms) }) }); document.getElementById('clock').textContent = (await r.json()).now; });
</script>`;
}
