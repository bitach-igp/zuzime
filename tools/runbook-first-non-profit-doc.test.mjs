// T-2316: the runbook that turns on US banking and per-diems for the first non-profit (RUN-19). The flags and cards it names exist, the flags go
// on in one order in each environment, and in production the cards a flag rests on stand before it. Node only:
// `node --test tools/runbook-first-non-profit-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(ROOT + p, 'utf8');
const RUN_FILE = 'docs/runbooks/RUN-19-first-non-profit.md';
const RECON = 'institutions.usBankingRecon';
const ORDER = [RECON, 'institutions.usBanking', 'wallet.perDiem', 'phase1.joinPage', 'institutions.perDiemFunding'];
/** A flag this card may name before the registry has it, and the card that adds it. */
const ADDED_BY = new Map([['institutions.perDiemFunding', 'T-2305']]);

const registry = () => new Map(JSON.parse(read('config/flags.json')).map((f) => [f.key, f]));
const cards = (t) => [...new Set(t.match(/\bT-\d{4}\b/g) ?? [])];
const section = (t, heading) => {
  const start = t.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `no "## ${heading}" section`);
  const end = t.indexOf('\n## ', start + 1);
  return t.slice(start, end < 0 ? t.length : end);
};
/** The numbered steps of a section, each with the lines under it; they count up from 1. */
const steps = (s) => {
  const list = s.split(/\n(?=\d+\. )/).slice(1);
  list.forEach((step, i) => assert.ok(step.startsWith(`${i + 1}. `), `step ${i + 1} is out of place`));
  return list;
};
const turnedOn = (s) => [...s.matchAll(/Turn on `([^`]+)`/g)].map((m) => m[1]);
/** The index of the one step that turns `flag` on. */
const stepOf = (list, flag) => {
  const at = list.flatMap((s, i) => (turnedOn(s).includes(flag) ? [i] : []));
  assert.equal(at.length, 1, `${flag} is turned on in ${at.length} steps`);
  return at[0];
};
/** Inside the step that turns `flag` on, `card` is named before the turn-on. */
const assertBeforeFlag = (list, card, flag) => {
  const i = stepOf(list, flag);
  const before = [...list.slice(0, i), list[i].slice(0, list[i].indexOf(`Turn on \`${flag}\``))].join('\n');
  assert.ok(before.includes(card), `${card} does not stand before ${flag}`);
};

test('RUN-19 has the runbook header, sections and index row', () => {
  const t = read(RUN_FILE);
  assert.match(t, /^# RUN-19 \S/m);
  assert.match(t, /^Owner: .+Severity: .+Last tested: /m);
  assert.match(t, /^Alert: /m);
  assert.match(t, /^Related: /m);
  for (const h of ['First five minutes', 'Staging, in order', 'Production, in order', 'Stop and go back', 'Member message', 'Verify it is over']) section(t, h);
  const row = read('docs/runbooks/README.md').split('\n').find((l) => l.startsWith('| [RUN-19 '));
  assert.ok(row?.includes('(RUN-19-first-non-profit.md)'), 'no RUN-19 index row');
  assert.equal(row.split('|').slice(1, -1).length, 5);
});

test('every flag, card and file RUN-19 names exists', () => {
  const t = read(RUN_FILE);
  const flags = registry();
  const named = [...new Set([...t.matchAll(/`((?:institutions|wallet|phase1|p2p|funding|card|il|bit|fx|payouts)\.[A-Za-z0-9.]+)`/g)].map((m) => m[1]))];
  for (const f of ORDER) assert.ok(named.includes(f), `${f} is not named`);
  for (const f of named) {
    if (flags.has(f)) continue;
    const card = ADDED_BY.get(f);
    assert.ok(card, `${f} is not a flag of the registry`);
    assert.ok(t.includes(card) && read(`specs/tasks/${card}.md`).includes(`New flag \`${f}\``), `${card} does not add ${f}`);
  }
  for (const c of cards(t)) assert.ok(existsSync(`${ROOT}specs/tasks/${c}.md`), `${c} is not a card`);
  for (const [, p] of t.matchAll(/`((?:docs|config|specs)\/[\w./-]+\.\w+)`/g)) assert.ok(existsSync(ROOT + p), `${p} does not exist`);
  for (const [, n] of t.matchAll(/\bRUN-(\d\d)\b/g)) assert.ok(read('docs/runbooks/README.md').includes(`(RUN-${n}-`), `RUN-${n} is not a runbook`);
});

test('the flags go on once each, in one order, in each environment', () => {
  const t = read(RUN_FILE);
  for (const env of ['Staging', 'Production']) assert.deepEqual(turnedOn(section(t, `${env}, in order`)), ORDER, env);
  assert.deepEqual(turnedOn(t), [...ORDER, ...ORDER], 'a flag is turned on outside the two orders');
});

test('every step says what is seen', () => {
  const t = read(RUN_FILE);
  for (const [env, count] of [['Staging', 13], ['Production', 10]]) {
    const list = steps(section(t, `${env}, in order`));
    assert.equal(list.length, count, env);
    list.forEach((s, i) => assert.match(s, /^\s+Seen: \S/m, `${env} step ${i + 1}`));
  }
});

test('in production the cards a flag rests on stand before it', () => {
  const list = steps(section(read(RUN_FILE), 'Production, in order'));
  const need = {
    'institutions.usBanking': ['T-2187', 'T-2294', 'T-2295', 'T-2296', 'T-2298', 'T-2299', 'T-2308'],
    'wallet.perDiem': ['T-2279', 'T-2280', 'T-2290', 'T-2291', 'T-2292', 'T-2302', 'T-2303', 'T-2310', 'T-2311'],
    'phase1.joinPage': ['T-2297', 'T-2300', 'T-2317'],
    'institutions.perDiemFunding': ['T-2304', 'T-2305', 'T-2320'],
  };
  for (const [flag, names] of Object.entries(need)) for (const c of names) assertBeforeFlag(list, c, flag);
  const application = list.findIndex((s) => /`\/us-banking`/.test(s));
  assert.ok(application >= 0 && application < stepOf(list, 'wallet.perDiem'), 'the application does not stand before wallet.perDiem');
  assert.ok(list[application].indexOf('T-2311') >= 0 && list[application].indexOf('T-2311') < list[application].indexOf('`/us-banking`'), 'T-2311 does not stand before the application');
  assert.ok(list.findIndex((s) => s.includes('answers 0 and 0')) < stepOf(list, 'institutions.usBanking'), 'the SQL check comes late');
});

test('staging names what must be deployed before its first step, and checks the SQL before the first flag', () => {
  const s = section(read(RUN_FILE), 'Staging, in order');
  const intro = s.slice(0, s.indexOf('\n1. '));
  for (const c of ['T-2279', 'T-2280', 'T-2290', 'T-2298', 'T-2299', 'T-2304', 'T-2305', 'T-2308', 'T-2310', 'T-2319', 'T-2320']) assert.ok(intro.includes(c), `${c} is not named`);
  const list = steps(s);
  assertBeforeFlag(list, 'T-2308', 'institutions.usBanking');
  assert.ok(list[stepOf(list, 'institutions.perDiemFunding')].split('Turn on `')[0].includes('T-2320'), 'the funding step does not name T-2320 before its flag');
  const sql = list.findIndex((x) => x.includes('answers 0 and 0'));
  assert.ok(sql >= 0 && sql < stepOf(list, 'institutions.usBanking'));
});

test('the step before the funding sees the money in the home account, in each environment', () => {
  const t = read(RUN_FILE);
  for (const env of ['Staging', 'Production']) {
    const list = steps(section(t, `${env}, in order`));
    const seen = list[stepOf(list, 'institutions.perDiemFunding') - 1].split('Seen: ')[1];
    assert.match(seen, /`\/us-banking`.*balance.*at least the amount/, env);
  }
});

test('T-2319 stands before the first step after the open that sees the card, in each environment', () => {
  const t = read(RUN_FILE);
  for (const env of ['Staging', 'Production']) {
    const list = steps(section(t, `${env}, in order`));
    const sees = list.findIndex((s) => /its card/.test(s.split('Seen: ')[1]));
    assert.ok(sees >= 0, `${env}: no step sees the card`);
    const before = [...list.slice(0, sees), list[sees].split('Seen: ')[0]].join('\n');
    assert.match(before, /T-2319[^.]*(is|are) deployed/, env);
  }
});

test('staging has one clean night of reconciliation after the funding, and production waits for staging', () => {
  const t = read(RUN_FILE);
  const list = steps(section(t, 'Staging, in order'));
  const night = list[stepOf(list, 'institutions.perDiemFunding') + 1];
  assert.match(night, /one night of `us-banking-recon`/);
  assert.match(night.split('Seen: ')[1], /kind=recon_break&status=open` lists nothing/);
  assert.match(section(t, 'Production, in order').split('\n1. ')[0], /every step of staging is done, the clean night after its funding included/);
});

test('the trigger text that T-2305 gives its flag names the cards of the funding step', () => {
  const line = read('specs/tasks/T-2305.md').split('\n').find((l) => l.includes('New flag `institutions.perDiemFunding`'));
  const trigger = line.slice(line.indexOf('Turn-on trigger:'));
  for (const w of ['T-2304', 'T-2320']) assert.ok(trigger.includes(w), `the trigger does not name ${w}`);
});

test('the case kinds that stop the next step are kinds of the ops queue', () => {
  const stop = section(read(RUN_FILE), 'Stop and go back');
  const types = read('apps/admin/src/data/types.ts');
  for (const k of ['per_diem_open_unconfirmed', 'perdiem_owner_rejected', 'per_diem_credit_stuck', 'recon_break']) {
    assert.ok(stop.includes(`\`${k}\``), `${k} is not named`);
    assert.ok(types.includes(`'${k}'`), `${k} is not a case kind`);
  }
  assert.match(stop, /two admins/);
});

test('the triggers name the cards of their step and this runbook, and the flags stay off by default', () => {
  const flags = registry();
  const need = {
    'institutions.usBanking': ['T-2187', 'T-2294', 'T-2295', 'T-2296', 'T-2298', 'T-2299', 'T-2308', 'contract suite'],
    'wallet.perDiem': ['T-2279', 'T-2280', 'T-2290', 'T-2291', 'T-2292', 'T-2302', 'T-2303', 'T-2310', 'T-2311', 'T-2031', 'T-2040', 'T-2044', 'T-1960', 'T-2041', 'T-2047', 'T-2048', 'T-2049'],
    'phase1.joinPage': ['T-2073 to T-2082', 'T-2092', 'T-2291', 'T-2297', 'T-2300', 'T-2317'],
    [RECON]: ['Before wallet.enabled turns on for hosted loads on Crowded', 'T-1453 gate 9', 'institution-banking bound to crowded'],
  };
  for (const [key, words] of Object.entries(need)) {
    const f = flags.get(key);
    assert.equal(f.defaultProd, false, key);
    for (const w of [...words, RUN_FILE]) assert.ok(f.turnOnTrigger.includes(w), `${key} does not name ${w}`);
    for (const c of cards(f.turnOnTrigger)) assert.ok(existsSync(`${ROOT}specs/tasks/${c}.md`), `${c} is not a card`);
  }
});

test('RUN-19 keeps the public-repository rules: no id, number, address, amount or host', () => {
  const t = read(RUN_FILE);
  assert.ok(!/\b\d{12}\b|arn:aws|[\w.+-]+@[\w-]+\.\w+|https?:\/\/|\+\d{6,}|PRV-\d|[$₪]\s?\d/i.test(t));
  assert.ok(!/\b[0-9a-f]{8}-[0-9a-f]{4}-/i.test(t));
});

// T-2323: what a step needs to know is on the page, and each fact is the one the code has.
const NIGHT = 'What a clean night has read';
const envSteps = (env) => steps(section(read(RUN_FILE), `${env}, in order`));

test('the reconciliation has its own flag, on before US banking and left on when the flags go back', () => {
  assert.ok(read('apps/worker/src/recon/us-banking.ts').includes(`US_BANKING_RECON_FLAG = '${RECON}'`));
  const t = read(RUN_FILE);
  for (const env of ['Staging', 'Production']) {
    const list = envSteps(env);
    assert.equal(stepOf(list, RECON), stepOf(list, 'institutions.usBanking'), env);
  }
  const back = section(t, 'Stop and go back').split('\n').find((l) => l.startsWith('- To go back'));
  assert.ok(back.includes('`wallet.perDiem`, `institutions.usBanking`.'), 'US banking is not the last flag to go off');
  assert.match(back, /check that `institutions\.usBankingRecon` is on.*Leave it on/);
  const offAndOn = envSteps('Staging').at(-1);
  assert.match(offAndOn, /`wallet\.perDiem`, `institutions\.usBanking`\. Leave `institutions\.usBankingRecon` on/);
});

test('a clean night counts once the run is shown to have read the institution', () => {
  const s = section(read(RUN_FILE), NIGHT);
  const worker = read('apps/worker/src/recon/us-banking.ts');
  assert.ok(s.includes('`INSTITUTION_MARKETS`') && read('contracts/runtime-config/worker.json').includes('"INSTITUTION_MARKETS"'));
  assert.ok(s.includes('`flag_off`') && worker.includes("skipped: 'flag_off'"));
  const sql = s.match(/```sql\n([\s\S]*?)```/)[1];
  assert.match(sql, /^begin transaction read only;[\s\S]*rollback;\n$/);
  // The institutions are chosen as the run chooses them, and the pair is the one it keeps.
  for (const part of ['select distinct on (institution_id) institution_id, status, shares_platform_account', "x.entity_type = 'institution_us_banking'", "e.status = 'approved' and not e.shares_platform_account"]) {
    assert.ok(sql.includes(part) && worker.includes(part), part);
  }
  assert.ok(sql.includes("'us_recon_allowance'") && worker.includes("ALLOWANCE_PAIR = 'us_recon_allowance'"));
  assert.ok(sql.includes('ops.job_run') && read('apps/worker/src/jobs.ts').includes('insert into ops.job_run (job, run_date, started_at, finished_at)'));
  const staging = envSteps('Staging');
  const production = envSteps('Production');
  for (const step of [staging[stepOf(staging, 'institutions.perDiemFunding') + 1], production.at(-1)]) assert.ok(step.split('Seen: ')[1].includes(`"${NIGHT}"`), step);
});

test('in production the first night after the funding shows the allowance matched before more people are added', () => {
  const production = envSteps('Production');
  assert.equal(stepOf(production, 'institutions.perDiemFunding'), production.length - 2);
  assert.match(production.at(-1).split('Seen: ')[1], /the first night after the funding of step 9 shows its allowance with `matched` true/);
  assert.ok(section(read(RUN_FILE), NIGHT).includes('as matched'));
});

test('the first funding is the smallest amount for one person, and the amount is checked before the run, in each environment', () => {
  for (const env of ['Staging', 'Production']) {
    const list = envSteps(env);
    const step = list[stepOf(list, 'institutions.perDiemFunding')].split('Seen: ')[0];
    assert.match(step, /smallest amount/, env);
    const check = step.search(/check that Preview shows one beneficiary and that amount/);
    assert.ok(check >= 0 && check < step.indexOf('"Run with passkey"'), `${env}: the amount is not checked before the run`);
  }
});

test('in staging each control person has an approved T2 or the recorded bank check before the decision', () => {
  assert.ok(read('apps/api/src/institutions/kyb.ts').includes('control_person_not_t2'));
  const heading = 'Record the bank’s identity check';
  assert.ok(read('apps/admin/app/institutions/[id]/kyb/page.tsx').includes(`<h3>${heading}</h3>`));
  const kyb = envSteps('Staging').find((s) => /KYB page/.test(s));
  const either = kyb.search(/each control person has one of two things: an approved T2 identity check[^.]*, or the bank's own identity check/);
  assert.ok(either >= 0 && either < kyb.indexOf('decides'));
  assert.ok(kyb.includes(`"${heading}"`) && kyb.indexOf(heading) < kyb.indexOf('decides'));
  const live = envSteps('Production').find((s) => /its KYB are done/.test(s));
  assert.match(live, /T2 approved or the bank's check recorded for each control person before the decision/);
  assert.match(live, /T-2346/);
});

test('staging says where the institution id comes from, and sets it for T-2257 before the application', () => {
  const list = envSteps('Staging');
  const made = list.findIndex((s) => s.includes('`/institutions/new`'));
  const application = list.findIndex((s) => /opens `\/us-banking`/.test(s));
  assert.ok(made >= 0 && made < application);
  assert.match(list[made], /institution id is the last part of the address/);
  const step = list[application];
  const set = step.indexOf('`US_BANKING_SANDBOX_LINK`');
  assert.ok(set >= 0 && set < step.indexOf('deploy') && step.indexOf('deploy') < step.search(/opens `\/us-banking`/), 'the setting and its deploy do not stand before the application');
  assert.ok(read('contracts/runtime-config/api.json').includes('"US_BANKING_SANDBOX_LINK"'));
});

test('the first sign-in is told by the words of the app, and how sandbox money arrives', () => {
  const list = envSteps('Staging');
  const words = read('apps/mobile/src/i18n.ts');
  const signIn = list.find((s) => /The person signs in/.test(s));
  for (const w of ["Can't use passkey?", 'Send code', 'Create passkey']) assert.ok(signIn.includes(`"${w}"`) && words.includes(w), w);
  assert.match(signIn, /account recovery/);
  const money = list[stepOf(list, 'institutions.perDiemFunding') - 1].split('Seen: ')[0];
  assert.match(money, /inside the bank's sandbox/);
});

test('the night that counts after a funding is the first run after the Israel day of the funding has ended (T-2388)', () => {
  const night = section(read(RUN_FILE), NIGHT);
  assert.match(night, /the first run that starts after the Israel day of the funding has ended/);
  assert.match(night, /between 00:00 and 03:00 Israel time is read by the run of the next date/);
  const worker = read('apps/worker/src/recon/us-banking.ts');
  assert.match(worker, /const day = previousIsraelDay\(now\);/);
  const pointer = /which night: item 4 of "What a clean night has read"/;
  assert.match(envSteps('Staging')[11], pointer);
  assert.match(envSteps('Production').at(-1), pointer);
});

test('the staging step that creates the institution names the country as the form does (T-2388)', () => {
  const view = read('apps/admin/src/institutions/view.ts');
  const label = view.match(/COUNTRY_LABEL = '([^']+)'/)[1];
  const choice = view.match(/\{ market: 'US', words: '([^']+)' \}/)[1];
  const step = envSteps('Staging')[3];
  assert.ok(step.includes(`"${label}"`), 'the form\'s label');
  assert.ok(step.includes(choice), 'the form\'s choice');
  assert.doesNotMatch(read(RUN_FILE), /market US\./);
});

test('in production the step that sees the money names T-2309 as deployed before it (T-2343)', () => {
  const list = envSteps('Production');
  const money = list[stepOf(list, 'institutions.perDiemFunding') - 1];
  assert.match(money.split('Seen: ')[0], /T-2309 is deployed: with it the institution's finance staff reach the details that they send dollars to/);
});

test('who changes a flag is told for each environment, and the production steps keep two admins (T-2343)', () => {
  const line = read(RUN_FILE).split('\n').find((l) => l.startsWith('- A flag is changed'));
  assert.match(line, /In production one admin proposes and a different admin approves/);
  assert.match(line, /In staging the same admin may do both/);
  assert.match(line, /passkey/);
  const api = read('apps/api/src/approvals/own-approval.ts').match(/OWN_APPROVAL_IN[^=]*= new Set\(\[([^\]]*)\]\)/)[1];
  assert.ok(api.includes("'staging'") && !api.includes("'prod'"), 'the API has another rule');
  assert.match(envSteps('Production')[0], /two admins/);
});
