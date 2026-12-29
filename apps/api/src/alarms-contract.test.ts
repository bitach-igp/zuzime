// T-0054: the alert table in docs/runbooks/README.md and the alarms in infra/terraform/modules/alarms are one contract. Every row
// must have an alarm whose description names the alert and its RUN number, every worker job must have a stale-job alarm that treats
// missing data as breaching (a dead worker emits nothing), and the alarms must match the metrics the apps emit by dimension set.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { METRIC_DEFS, METRICS_NAMESPACE } from '@zuz/domain';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), 'utf8');

const MODULE = 'infra/terraform/modules/alarms';
const moduleSource = (): string =>
  fs
    .readdirSync(path.join(ROOT, MODULE))
    .filter((f) => f.endsWith('.tf'))
    .map((f) => read(`${MODULE}/${f}`))
    .join('\n');

interface AlertRow {
  alert: string;
  runs: string[];
}

/** The rows of the "Alerts that page" table: alert name and every RUN number the row cites. */
function alertRows(): AlertRow[] {
  const readme = read('docs/runbooks/README.md');
  const section = readme.split(/^## Alerts that page\s*$/m)[1]?.split(/^## /m)[0];
  if (!section) throw new Error('no "Alerts that page" section');
  const rows = section
    .split('\n')
    .filter((l) => l.startsWith('|'))
    .map((l) => l.split('|').map((c) => c.trim()))
    .filter((cells) => cells.length >= 4 && cells[1] !== 'Alert' && !/^-+$/.test(cells[1] ?? ''))
    .map((cells) => ({ alert: cells[1] ?? '', runs: [...(cells[3] ?? '').matchAll(/RUN-\d{2}/g)].map((m) => m[0]) }));
  return rows;
}

/** Every description the alarms and the backup rule set (one line each); a name such as "us-banking-recon" is not a description. */
function descriptions(): string[] {
  const out: string[] = [];
  const blocks = read(`${MODULE}/main.tf`).split(/^resource "/m).filter((b) => /^aws_cloudwatch_(metric_alarm|event_rule)"/.test(b));
  for (const block of blocks) {
    const line = /^\s*(?:alarm_description|description)\s*=\s*(.*)$/m.exec(block)?.[1] ?? '';
    out.push(...[...line.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? '').filter((d) => d.includes(' ')));
  }
  return out;
}

/** An environment names the RUN of a per-service alarm (`Runbook ${each.value.run}`); that is checked where it is passed. */
const NAMES_RUN = /RUN-\d{2}|\$\{each\.value\.run\}/;

describe('runbook alert table and alarms (T-0054)', () => {
  it('reads every row of the table', () => {
    const rows = alertRows();
    expect(rows.length).toBeGreaterThanOrEqual(10);
    for (const r of rows) {
      expect(r.alert, 'row has an alert name').not.toBe('');
      expect(r.runs.length, `${r.alert} cites a RUN`).toBeGreaterThan(0);
    }
  });

  it('every row has an alarm whose description names the alert and each RUN of the row', () => {
    const found = descriptions();
    const missing = alertRows().filter((r) => !found.some((d) => d.includes(r.alert) && r.runs.every((run) => d.includes(run))));
    expect(missing.map((r) => `${r.alert} (${r.runs.join(', ')})`)).toEqual([]);
  });

  it('every description names a runbook, unless it is a ticket', () => {
    const bad = descriptions().filter((d) => !NAMES_RUN.test(d) && !d.includes('(ticket)'));
    expect(bad).toEqual([]);
  });

  it('every RUN named in a description has a runbook file', () => {
    const runs = new Set(descriptions().flatMap((d) => [...d.matchAll(/RUN-\d{2}/g)].map((m) => m[0])));
    const files = fs.readdirSync(path.join(ROOT, 'docs/runbooks'));
    for (const run of runs) expect(files.some((f) => f.startsWith(`${run}-`)), run).toBe(true);
  });

  it('has a stale-job alarm per worker job, with missing data breaching', () => {
    const jobs = [...read('apps/worker/src/jobs.ts').matchAll(/name:\s*'([a-z0-9-]+)'/g)].map((m) => m[1] ?? '');
    expect(jobs.length).toBeGreaterThan(20);
    const table = /jobs\s*=\s*\{([\s\S]*?)\n\s{2}\}/.exec(read(`${MODULE}/main.tf`))?.[1] ?? '';
    const alarmed = [...table.matchAll(/^\s*"([a-z0-9-]+)"\s*=/gm)].map((m) => m[1] ?? '');
    expect([...alarmed].sort()).toEqual([...jobs].sort());
    const stale = /resource "aws_cloudwatch_metric_alarm" "job_stale" \{[\s\S]*?\n\}/.exec(moduleSource())?.[0] ?? '';
    expect(stale).toContain('metric_name         = "job.age_s"');
    expect(stale).toContain('treat_missing_data  = "breaching"');
  });

  it('every environment watches desired versus running tasks on every worker service, and that alarm pages', () => {
    // job.age_s has no market dimension, so one dead market worker is seen only by this alarm.
    for (const env of ['staging', 'prod']) {
      const main = read(`infra/terraform/envs/${env}/main.tf`);
      expect(main, env).toMatch(/for k, m in module\.worker : "worker-\$\{k\}"/);
    }
    const ecs = /resource "aws_cloudwatch_metric_alarm" "ecs_tasks" \{[\s\S]*?\n\}/.exec(moduleSource())?.[0] ?? '';
    expect(ecs).toContain('alarm_actions       = [local.pages_arn]');
  });

  it('alarms on application metrics use the namespace and exact dimension sets the app emits', () => {
    const src = moduleSource();
    expect(src).toContain(`namespace   = "${METRICS_NAMESPACE}"`);
    // alarm resource -> [metric, dimension names it sets]
    const expected: Record<string, [keyof typeof METRIC_DEFS, string[]]> = {
      jit_latency: ['jit.decision_ms', []],
      jit_errors: ['jit.error', []],
      webhook_lag: ['webhook.lag_s', ['market']],
      recon_break_amount: ['recon.break_open_usd', []],
      recon_break_age: ['recon.break_oldest_h', []],
      workflow_failure: ['job.failure', ['job']],
      job_failure_ticket: ['job.failure', ['job']],
      transfer_stuck: ['transfer.stuck', ['state', 'market']],
      job_stale: ['job.age_s', ['job']],
      port_errors: ['provider.error', ['port']],
      us_banking_errors: ['provider.error', ['port']],
      sso_link_written: ['staff.sso_link_written', []],
      sso_invite_accepted: ['staff.sso_invite_accepted', []],
      staff_deprovision_refused: ['staff.deprovision_refused', ['reason']],
      staff_drift_guard_ticket: ['staff.drift_refused', ['reason']],
      staff_drift_guard_standing: ['staff.drift_refused', ['reason']],
      staff_drift_finish_abandoned: ['staff.drift_finish_abandoned', []],
      staff_deprovision_lag: ['staff.deprovision_lag_s', []],
      auth_alert_undelivered: ['auth.alert_undelivered', []],
      zuz_staff_sign_in_failures: ['zuz_staff.sign_in_failures', []],
      notice_failed: ['notice.failed', []],
    };
    for (const [resource, [metric, dims]] of Object.entries(expected)) {
      const body = new RegExp(`resource "aws_cloudwatch_metric_alarm" "${resource}" \\{([\\s\\S]*?)\\n\\}`).exec(src)?.[1];
      expect(body, resource).toBeDefined();
      expect(body, resource).toContain(`metric_name         = "${metric}"`);
      const set = /dimensions = \{([\s\S]*?)\}/.exec(body ?? '')?.[1] ?? '';
      expect([...set.matchAll(/^\s*([A-Za-z]+)\s*=/gm)].map((m) => m[1]).sort(), resource).toEqual([...dims].sort());
      expect([...METRIC_DEFS[metric].dimensions].sort(), `${resource} matches METRIC_DEFS`).toEqual([...dims].sort());
    }
  });

  it('the WorkOS removal path pages through RUN-10, and only where a real removal can be waiting (T-1117)', () => {
    // Exactly three paging rows name RUN-10 (refused, standing guard, abandoned); the lag and the first-day guard refusal are tickets.
    const rows = alertRows().filter((r) => r.runs.includes('RUN-10'));
    expect(rows.map((r) => r.alert).sort()).toEqual(['Staff drift guard standing', 'Staff removal abandoned', 'Staff removal refused']);
    const found = descriptions();
    for (const r of rows) expect(found.filter((d) => d.includes(r.alert) && d.includes('RUN-10')), r.alert).toHaveLength(1);
    const src = moduleSource();
    const body = (resource: string): string => new RegExp(`resource "aws_cloudwatch_metric_alarm" "${resource}" \\{([\\s\\S]*?)\\n\\}`).exec(src)?.[1] ?? '';
    // A refusal pages for these two reasons only: config drift between WorkOS and orgIdp.orgs (T-1118 closes the cause).
    expect(body('staff_deprovision_refused')).toContain('for_each            = toset(["unknown_org", "scim_unauthorized"])');
    for (const r of ['staff_deprovision_refused', 'staff_drift_guard_standing', 'staff_drift_finish_abandoned']) expect(body(r), r).toContain('alarm_actions       = [local.pages_arn]');
    for (const r of ['staff_drift_guard_ticket', 'staff_deprovision_lag']) {
      expect(body(r), r).toContain('alarm_actions       = [local.tickets_arn]');
      expect(body(r), r).toMatch(/alarm_description\s*=\s*".*\(ticket\).*RUN-10/);
    }
    for (const r of ['staff_drift_guard_ticket', 'staff_drift_guard_standing']) expect(body(r), r).toContain('reason = "guard_half"');
  });

  it('Zuz staff sign-in failures page through RUN-14, and a mailed-only row never names a metric that has an alarm (T-1627)', () => {
    const row = alertRows().find((r) => r.alert === 'Zuz staff sign-in failures');
    expect(row?.runs).toEqual(['RUN-14']);
    const found = descriptions();
    expect(found.filter((d) => d.includes('Zuz staff sign-in failures') && d.includes('RUN-14'))).toHaveLength(1);
    const src = moduleSource();
    const body = /resource "aws_cloudwatch_metric_alarm" "zuz_staff_sign_in_failures" \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(body).toContain('alarm_actions       = [local.pages_arn]');
    expect(body).toContain('treat_missing_data  = "notBreaching"');
    // The mailed section lists the mails that have no alarm: none of its rows may name a metric (or audit action) an alarm reads.
    const mailed = read('docs/runbooks/README.md').split(/^## Mailed alerts \(no alarm\)\s*$/m)[1]?.split(/^## /m)[0] ?? '';
    const rows = mailed.split('\n').filter((l) => l.startsWith('|') && !/^\|\s*(Mail|-)/.test(l));
    expect(rows.length).toBeGreaterThan(0);
    const alarmed = new Set([...src.matchAll(/metric_name\s*=\s*"([^"]+)"/g)].map((m) => m[1] ?? ''));
    for (const r of rows) for (const name of [...r.matchAll(/`([a-z_.]+\.[a-z_.]+)`/g)].map((m) => m[1] ?? '')) expect(alarmed.has(name), `${name} has an alarm but is listed as mailed only`).toBe(false);
    expect(METRIC_DEFS['zuz_staff.sign_in_failures'].dimensions).toEqual([]);
  });

  it('every application metric an alarm or a dashboard widget names is one the apps declare, with its exact dimensions (T-2188, TST-NOT-001, TST-NOT-002)', () => {
    const dimensionsOf = (name: string): string[] | undefined => {
      const def = (METRIC_DEFS as Record<string, { dimensions: readonly string[] } | undefined>)[name];
      return def ? [...def.dimensions].sort() : undefined;
    };
    const src = moduleSource();
    const alarms = [...src.matchAll(/^resource "aws_cloudwatch_metric_alarm" "(\w+)" \{([\s\S]*?)\n\}/gm)].filter((m) => /^\s*namespace\s*=\s*local\.namespace$/m.test(m[2] ?? ''));
    expect(alarms.length).toBeGreaterThanOrEqual(20);
    for (const [, resource, body = ''] of alarms) {
      const metric = /metric_name\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? '';
      const set = /dimensions = \{([\s\S]*?)\}/.exec(body)?.[1] ?? '';
      expect([...set.matchAll(/^\s*([A-Za-z]+)\s*=/gm)].map((m) => m[1]).sort(), `alarm ${resource}: ${metric}`).toEqual(dimensionsOf(metric));
    }
    // A widget's series is [namespace, metric, dimension name, value, ..., { options }]; the names are the quoted strings, the values are expressions.
    const series = [...src.matchAll(/\[local\.namespace, "([^"]+)"([^{\]]*)\{/g)];
    expect(series).toHaveLength([...src.matchAll(/\[local\.namespace,/g)].length);
    for (const [, metric = '', rest = ''] of series) expect([...rest.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(), `widget: ${metric}`).toEqual(dimensionsOf(metric));
    const shown = series.map((m) => m[1]);
    const sent = read('apps/worker/src/jobs.ts') + read('apps/worker/src/notify/webhook-delivery.ts');
    for (const name of ['notice.failed', 'webhook.delivery_succeeded', 'webhook.delivery_failed', 'webhook.delivery_exhausted', 'webhook.delivery_deferred']) {
      expect(shown, `widget: ${name}`).toContain(name);
      expect(sent, `the worker sends ${name}`).toContain(`'${name}':`);
    }
  });

  it('five failed notices in 15 minutes open a ticket through RUN-05 and never page (T-2188, TST-NOT-002)', () => {
    const body = /resource "aws_cloudwatch_metric_alarm" "notice_failed" \{([\s\S]*?)\n\}/.exec(moduleSource())?.[1] ?? '';
    expect(body).toContain('alarm_actions       = [local.tickets_arn]');
    expect(body).not.toContain('pages_arn');
    expect(body).toMatch(/alarm_description\s*=\s*"Notices failed \(ticket\).*RUN-05/);
    const runbook = read('docs/runbooks/RUN-05-webhook-backlog.md');
    expect(runbook).toMatch(/^## Notices that failed/m);
    for (const name of ['notice.failed', 'webhook.delivery_succeeded', 'webhook.delivery_failed', 'webhook.delivery_exhausted', 'webhook.delivery_deferred']) expect(runbook).toContain(`\`${name}\``);
  });

  it('provider.error splits by provider only as a second dimension set, and webhook.rejected has no alarm (T-0689)', () => {
    expect(METRIC_DEFS['provider.error'].dimensions).toEqual(['port']);
    expect(METRIC_DEFS['provider.error'].optional).toEqual(['provider']);
    expect(METRIC_DEFS['webhook.rejected'].dimensions).toEqual(['provider', 'reason']);
    expect(moduleSource()).not.toContain('webhook.rejected');
  });
});
