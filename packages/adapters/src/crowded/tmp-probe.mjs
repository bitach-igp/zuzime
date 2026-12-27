import { randomBytes, randomInt } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const HOST = 'sandbox-api.crowdedfinance.com';
const BASE = `https://${HOST}/api/v1`;
const REASON = 'ByCustomer';

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const safeId = (v) => (typeof v === 'string' || typeof v === 'number') && /^[\w-]{1,64}$/.test(String(v));
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const lower = (v) => String(v ?? '').toLowerCase();
const statusWord = (v) => (v === undefined || v === null ? 'none' : ['Active', 'Failed', 'Archived'].includes(v) ? v : 'Other');
const listOf = (b) => (Array.isArray(b?.data) ? b.data : Array.isArray(b?.data?.data) ? b.data.data : undefined);

function keyNames(value) {
  const out = new Set();
  const word = (k) => (/^[A-Za-z_]{1,40}$/.test(k) ? k : '<key>');
  const walk = (x, prefix, depth) => {
    if (Array.isArray(x)) return x.forEach((e) => walk(e, `${prefix}[]`, depth));
    if (!isObj(x) || depth >= 3) return;
    for (const [k, v] of Object.entries(x)) {
      const p = prefix ? `${prefix}.${word(k)}` : word(k);
      out.add(p);
      walk(v, p, depth + 1);
    }
  };
  walk(value, '', 0);
  return [...out].sort().join(', ') || 'none';
}

function dryRun(out) {
  const c = `${BASE}/chapters/<chapter>/contacts`;
  for (const line of [
    'DRY RUN: nothing is sent and no environment variable is read.',
    `1. GET  ${c}?search=<test number>            (also without the +; abort if anyone has the number)`,
    `2. POST ${c}                                 {"data":[{contact A: fake name, example.com email, <test number>}]}`,
    `3. GET  ${c}/<A>  and  ?search=<test number>, ?search=<A email>`,
    `4. POST ${c}/<A>/archive                     {"reason":"${REASON}"}  (if 400/422, once more as {"data":{"reason":...}})`,
    '5. GET  the same three reads, and again after 10 seconds',
    `6. POST ${c}/<A>/archive                     (repeat)`,
    `7. POST ${c}                                 {"data":[{contact B: same <test number>, other fake name and email}]}`,
    '8. GET  search by number and by B email',
    `9. POST ${c}/<id>/archive                    cleanup: only contacts carrying this run's own email`,
  ]) out(line);
}

export async function main(argv, env, { fetch, sleep, out }) {
  const unknown = argv.filter((a) => a !== '--dry-run');
  if (unknown.length) {
    out('refused: the only option is --dry-run; nothing sent');
    return 2;
  }
  if (argv.includes('--dry-run')) {
    dryRun(out);
    return 0;
  }
  const override = (env.CROWDED_BASE_URL ?? '').replace(/\/$/, '');
  if (override && override !== BASE) {
    out('refused: CROWDED_BASE_URL is not the Crowded sandbox; nothing sent');
    return 2;
  }
  const token = env.CROWDED_SANDBOX_TOKEN || '';
  const chapter = env.CROWDED_SANDBOX_CHAPTER_ID || '';
  if (!token || !/^[\w-]{1,64}$/.test(chapter)) {
    out(`refused: CROWDED_SANDBOX_TOKEN ${token ? 'set' : 'missing'}, CROWDED_SANDBOX_CHAPTER_ID ${chapter ? 'set' : 'missing'} (must be a plain id); nothing sent`);
    return 2;
  }

  const run = randomBytes(6).toString('hex');
  const mobile = `+120255501${String(randomInt(0, 100)).padStart(2, '0')}`;
  const A = { firstName: 'Zzprobe', lastName: 'Donotuse', mobile, email: `archive-probe-a-${run}@example.com`, dateOfBirth: '1990-01-01' };
  const B = { firstName: 'Zzprobe', lastName: 'Secondfake', mobile, email: `archive-probe-b-${run}@example.com`, dateOfBirth: '1990-01-01' };
  const ours = new Set([A.email, B.email]);
  const mine = new Set(); // ids proven to be this run's: the record with that id carries one of this run's emails
  const secrets = [token, chapter, mobile, digits(mobile), A.email, B.email, run];
  const emit = (line) => {
    let s = String(line);
    for (const v of [...secrets].filter((x) => x.length >= 3).sort((a, b) => b.length - a.length)) s = s.split(v).join('<redacted>');
    out(s);
  };

  const contacts = `chapters/${chapter}/contacts`;
  let sent = 0;
  async function call(method, path, { query, body } = {}) {
    const rest = path === contacts ? '' : path.startsWith(`${contacts}/`) ? path.slice(contacts.length + 1) : undefined;
    const archiveId = rest?.endsWith('/archive') ? rest.slice(0, -'/archive'.length) : undefined;
    const allowed = (method === 'GET' && rest !== undefined && (rest === '' || safeId(rest)))
      || (method === 'POST' && rest === '')
      || (method === 'POST' && archiveId !== undefined && mine.has(archiveId));
    const url = new globalThis.URL(`${BASE}/${path}`);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
    if (!allowed || url.protocol !== 'https:' || url.host !== HOST) throw new Error('request not allowed');
    if (sent++ > 0) await sleep(1000);
    try {
      const res = await fetch(url.href, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
        signal: globalThis.AbortSignal.timeout(20000),
      });
      let parsed;
      try {
        parsed = await res.json();
      } catch {
        parsed = undefined;
      }
      return { status: res.status, ok: res.status >= 200 && res.status < 300, body: parsed };
    } catch {
      return { status: 0, ok: false, body: undefined }; // HTTP 0 = no answer (network or timeout)
    }
  }

  async function search(term) {
    const items = [];
    for (let offset = 0, page = 0; page < 20; page++) {
      const r = await call('GET', contacts, { query: { search: term, 'pagination[limit]': 100, 'pagination[offset]': offset } });
      const got = r.ok ? listOf(r.body) : undefined;
      if (!got) return { ok: false, status: r.status, items };
      items.push(...got.filter(isObj));
      offset += got.length;
      const total = r.body?.meta?.pagination?.total ?? r.body?.data?.meta?.pagination?.total;
      if (got.length === 0 || (typeof total === 'number' ? offset >= total : got.length < 100)) return { ok: true, status: r.status, items };
    }
    return { ok: false, status: 200, items };
  }

  const getOne = (id) => call('GET', `${contacts}/${id}`);
  const isOurs = (record) => isObj(record) && ours.has(lower(record.email));
  /** Adds an id to `mine` only when the vendor's own record for it carries this run's email. */
  async function claim(id) {
    if (!safeId(id)) return false;
    if (mine.has(String(id))) return true;
    const r = await getOne(String(id));
    if (r.ok && isOurs(r.body?.data)) mine.add(String(id));
    return mine.has(String(id));
  }

  async function observe(label, id, email) {
    const g = await getOne(id);
    const d = g.body?.data;
    emit(`${label}.get_by_id: HTTP ${g.status} status=${statusWord(d?.status)} archivedAt_set=${Boolean(d?.archivedAt)}`);
    const byPhone = await search(mobile);
    const byEmail = await search(email);
    const hit = (r) => r.items.find((c) => String(c.id) === id);
    for (const [name, r] of [['phone_search', byPhone], ['email_search', byEmail]]) {
      const h = hit(r);
      emit(`${label}.${name}: HTTP ${r.status} returns_contact=${r.ok ? Boolean(h) : 'unknown'} status=${statusWord(h?.status)}`);
    }
    return { get: g, byPhone, found: byPhone.ok ? Boolean(hit(byPhone)) : 'unknown', status: statusWord(hit(byPhone)?.status) };
  }

  async function create(label, details) {
    const r = await call('POST', contacts, { body: { data: [details] } });
    const e = Array.isArray(r.body?.data) ? r.body.data[0] : undefined;
    const hasId = isObj(e) && safeId(e.id);
    const errorText = lower(JSON.stringify([e?.error ?? null, r.ok ? null : r.body ?? null]));
    emit(`${label}.create: HTTP ${r.status} entry_status=${statusWord(e?.status)} has_id=${hasId} has_error=${Boolean(e?.error)} error_mentions_duplicate=${/duplicat|already|exist|unique|taken/.test(errorText)}`);
    emit(`${label}.create_keys: ${keyNames(r.body)}`);
    let id = hasId && (await claim(e.id)) ? String(e.id) : undefined;
    if (!id) {
      const s = await search(details.email);
      const h = s.items.find((c) => lower(c.email) === details.email);
      if (h && (await claim(h.id))) id = String(h.id);
    }
    const created = id !== undefined && r.ok && hasId && e.status !== 'Failed';
    return { id, created, response: r };
  }

  async function archive(label, id) {
    const path = `${contacts}/${id}/archive`;
    let r = await call('POST', path, { body: { reason: REASON } });
    emit(`${label}: HTTP ${r.status} status=${statusWord(r.body?.data?.status)}`);
    if (r.status === 400 || r.status === 422) {
      r = await call('POST', path, { body: { data: { reason: REASON } } });
      emit(`${label}_wrapped_body: HTTP ${r.status} status=${statusWord(r.body?.data?.status)}`);
    }
    if (!r.ok) emit(`${label}_keys: ${keyNames(r.body)}`);
    return r;
  }

  const answers = {
    archive_accepted: 'unknown',
    archived_still_in_phone_search: 'unknown',
    archived_status_in_search: 'unknown',
    archived_still_in_phone_search_after_10s: 'unknown',
    repeat_archive_http: 'unknown',
    same_number_new_contact_created: 'unknown',
    new_contact_is_the_old_record: 'unknown',
    first_phone_match_is_the_archived_one: 'unknown',
  };
  let completed = false;
  let createAttempted = false;
  try {
    for (const term of [mobile, digits(mobile)]) {
      const s = await search(term);
      if (!s.ok) {
        emit(`preflight: search failed, HTTP ${s.status}; nothing created`);
        return 1;
      }
      if (s.items.some((c) => digits(c.mobile).endsWith(digits(mobile).slice(-10)))) {
        emit('preflight: the test number already exists; nothing created (run again to draw another number)');
        return 1;
      }
    }
    emit('preflight: number_free=true');

    createAttempted = true;
    const a = await create('first', A);
    if (!a.created) {
      emit('stopped: the first contact was not created');
      return 1;
    }
    const before = await observe('before_archive', a.id, A.email);
    emit(`before_archive.phone_stored_as_sent: ${before.get.body?.data?.mobile === mobile}`);
    emit(`before_archive.name_stored_as_sent: ${before.get.body?.data?.firstName === A.firstName && before.get.body?.data?.lastName === A.lastName}`);
    emit(`before_archive.contact_keys: ${keyNames(before.get.body?.data)}`);

    const first = await archive('archive', a.id);
    answers.archive_accepted = first.ok || (await getOne(a.id)).body?.data?.status === 'Archived';
    if (!answers.archive_accepted) {
      emit('stopped: archive was not accepted');
      return 1;
    }
    const after = await observe('after_archive', a.id, A.email);
    answers.archived_still_in_phone_search = after.found;
    answers.archived_status_in_search = after.status;
    await sleep(10000);
    const later = await observe('after_10s', a.id, A.email);
    answers.archived_still_in_phone_search_after_10s = later.found;

    answers.repeat_archive_http = (await archive('repeat_archive', a.id)).status;

    const b = await create('second', B);
    answers.same_number_new_contact_created = b.created && b.id !== a.id ? true : b.response.status === 0 || b.response.status >= 500 ? 'unknown' : false;
    answers.new_contact_is_the_old_record = b.id === undefined ? false : b.id === a.id;
    const all = await search(mobile);
    if (all.ok) {
      const exact = all.items.filter((c) => c.mobile === mobile);
      emit(`after_second.phone_search: matches=${exact.length} statuses=${exact.map((c) => statusWord(c.status)).join(',') || 'none'}`);
      answers.first_phone_match_is_the_archived_one = exact.length > 0 && String(exact[0].id) === a.id && exact[0].status === 'Archived';
    }
    completed = true;
    return 0;
  } catch (e) {
    emit(`internal error: ${/^[A-Za-z]{1,32}$/.test(e?.name) ? e.name : 'unknown'}`);
    return 1;
  } finally {
    let clean = true;
    if (createAttempted) {
      try {
        for (const email of ours) {
          const s = await search(email);
          if (!s.ok) clean = false;
          for (const c of s.items) if (lower(c.email) === email) await claim(c.id);
        }
        let n = 0;
        for (const id of mine) {
          n++;
          let d = (await getOne(id)).body?.data;
          if (d?.status !== 'Archived') {
            await archive(`cleanup.archive_${n}`, id);
            d = (await getOne(id)).body?.data;
          }
          const done = d?.status === 'Archived';
          if (!done) clean = false;
          emit(`cleanup.contact_${n}: archived=${done} status=${statusWord(d?.status)}`);
        }
      } catch {
        clean = false;
      }
    }
    emit('--- answers ---');
    for (const [k, v] of Object.entries(answers)) emit(`${k}: ${v}`);
    emit(`completed: ${completed}`);
    emit(`cleanup_complete: ${clean}`);
    emit('--- end ---');
    if (!clean) process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const sleep = (ms) => new Promise((r) => globalThis.setTimeout(r, ms));
  const code = await main(process.argv.slice(2), process.env, { fetch: globalThis.fetch, sleep, out: (l) => console.log(l) });
  process.exitCode = process.exitCode || code;
}
