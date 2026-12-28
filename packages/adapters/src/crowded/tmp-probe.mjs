// Temporary sandbox embed check, not for merge. Prints statuses only; ids and links leave the job encrypted.
import { constants, createCipheriv, publicEncrypt, randomBytes, randomInt, randomUUID } from 'node:crypto';

const BASE = 'https://sandbox-api.crowdedfinance.com/api/v1';
const TITLE = 'Zzprobe embed check';

export async function main(mode, env, { fetch, out, pub }) {
  const override = (env.CROWDED_BASE_URL ?? '').replace(/\/$/, '');
  if (override && override !== BASE) { out('refused: not the sandbox; nothing sent'); return 2; }
  const token = env.CROWDED_SANDBOX_TOKEN || '';
  const chapter = env.CROWDED_SANDBOX_CHAPTER_ID || '';
  const email = (env.CROWDED_TEST_EMAIL || '').trim();
  if (!token || !/^[\w-]{1,64}$/.test(chapter) || !email.includes('@')) { out(`refused: token ${!!token} chapter ${!!chapter} email ${email.includes('@')}`); return 2; }
  const scrub = (s) => String(s)
    .split(token).join('<r>').split(chapter).join('<r>')
    .replace(/[^\s"']+@[^\s"']+/g, '<email>')
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '<uuid>')
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\d{5,}/g, '<n>')
    .slice(0, 300);
  const result = { mode, steps: [] };
  const names = (v) => (v && typeof v === 'object' ? Object.keys(Array.isArray(v) ? (v[0] ?? {}) : v).filter((k) => /^[A-Za-z]{1,30}$/.test(k)).join(',') : typeof v);

  async function call(label, method, path, body) {
    const res = await fetch(`${BASE}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify({ data: body }) }),
      signal: globalThis.AbortSignal.timeout(60_000),
    });
    const json = await res.json().catch(() => null);
    const data = json && typeof json === 'object' && 'data' in json ? json.data : json;
    out(`${new Date().toISOString()} ${label}: ${res.status} [${names(Array.isArray(data?.data) ? data.data : data)}]${res.ok ? '' : ` ${scrub(JSON.stringify(json))}`}`);
    result.steps.push({ label, status: res.status, at: new Date().toISOString(), body: json });
    return { ok: res.ok, status: res.status, data };
  }
  const list = (d) => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : []);
  const c = `chapters/${chapter}`;

  const found = await call('find contact', 'GET', `${c}/contacts?search=${encodeURIComponent(email)}`);
  let contact = list(found.data).find((x) => String(x.email).toLowerCase() === email.toLowerCase());

  if (mode === 'setup') {
    for (let i = 0; !contact && i < 4; i++) {
      const mobile = `+120255501${String(randomInt(0, 100)).padStart(2, '0')}`;
      const made = await call('create contact', 'POST', `${c}/contacts`, [{ firstName: 'Zzprobe', lastName: 'Embed', mobile, email, dateOfBirth: '1990-01-01' }]);
      const row = list(made.data)[0];
      if (row?.status === 'Active') contact = row;
      else out(`create contact item: ${scrub(JSON.stringify(row?.error ?? row?.status ?? null))}`);
    }
  }
  if (!contact) { out('no test contact; stopping'); finish(); return 1; }
  result.contactId = contact.id;

  if (mode === 'setup') {
    const opened = await call('open per-diem', 'POST', `${c}/accounts`, { items: [{ contactId: contact.id, product: 'perdiem', withDigitalCard: true }], idempotencyKey: randomUUID() });
    for (const r of opened.data?.results ?? []) out(`per-diem item: error=${!!r.error} account=${!!r.accountCreated} card=${!!r.cardCreated} ${r.error ? scrub(`${r.errorCode} ${r.message}`) : ''}`);
  }

  const accounts = await call('list accounts', 'GET', `${c}/accounts?pagination%5Blimit%5D=100`);
  result.accounts = list(accounts.data).filter((a) => a.contactId === contact.id || a.product === 'checking' || a.product === 'org')
    .map((a) => ({ id: a.id, product: a.product, status: a.status, balance: a.balance, hold: a.hold, available: a.available }));
  const cards = await call('list cards', 'GET', `${c}/cards?filter%5BdepositProduct%5D%5B%5D=perdiem&pagination%5Blimit%5D=100`);
  result.cards = list(cards.data).filter((x) => x.contactId === contact.id);
  out(`per-diem cards for the test contact: ${result.cards.length}`);

  const cols = await call('list collections', 'GET', `${c}/collections?search=${encodeURIComponent(TITLE)}`);
  let col = list(cols.data).find((x) => x.title === TITLE);
  if (mode === 'setup') {
    if (!col) col = (await call('create collection', 'POST', `${c}/collections`, { title: TITLE })).data;
    if (col?.id) {
      const intent = await call('create payment intent', 'POST', `${c}/collections/${col.id}/intents`, { contactId: contact.id, requestedAmount: 2000, payerIp: '203.0.113.10', userConsented: true });
      result.collectionId = col.id;
      result.intent = intent.data;
      out(`payment link present: ${typeof intent.data?.paymentUrl === 'string'}`);
    }
    const tok = await call('embedded token', 'POST', `${c}/contacts/${contact.id}/embedded-token`);
    result.embedded = tok.data;
    out(`token expiresIn: ${Number(tok.data?.expiresIn) || 'none'}`);
  } else if (col?.id) {
    const intents = await call('list intents', 'GET', `${c}/collections/${col.id}/intents`);
    result.intents = list(intents.data);
    for (const i of result.intents) for (const p of i.payments ?? []) out(`payment: ${scrub(`${p.method} ${p.status} ${p.incompleteReason ?? ''}`)}`);
    result.collection = (await call('get collection', 'GET', `${c}/collections/${col.id}`)).data;
    result.transactions = list((await call('list transactions', 'GET', `${c}/transactions?pagination%5Blimit%5D=100`)).data);
  }
  finish();
  return 0;

  function finish() {
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(result), 'utf8'), cipher.final()]);
    const wrapped = publicEncrypt({ key: pub, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
    const blob = [wrapped, iv, cipher.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
    for (let i = 0; i < blob.length; i += 120) out(`ENC ${blob.slice(i, i + 120)}`);
  }
}
