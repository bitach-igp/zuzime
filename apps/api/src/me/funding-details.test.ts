// The member's funding details (T-0738, REQ-WAL-002, ADR-018 option 2). TST-WAL-002: legal first and last name, email and an optional date of
// birth (or an invitation email only) are asked once and kept sealed; only the caller reads them back; the reader gives SubAccountService
// `{ owner }` (the mobile unsealed from the account row) or `{ inviteEmail }`, and nothing when no row exists. Fixture data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { parseFundingDetails } from './funding-details.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-11-18T09:00:00Z');
const sarah = uuidv7(NOW);
const dana = uuidv7(NOW);
const lone = uuidv7(NOW);
const tokens: Record<string, string> = {};
const MOBILE = '+14155550123';
const OWNER = { firstName: 'Sarah', lastName: 'Cohen', email: 'sarah.cohen@example.test', dateOfBirth: '1991-04-17' };

const call = (who: string | undefined, method: string, body?: unknown, extra: Record<string, string> = {}) =>
  dispatch(app, { method, url: '/v1/me/funding-details', headers: { ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}), ...extra }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
/** A W3C traceparent whose trace id (the problem body's `traceId`) contains the digits 1991: the shape a random id has about once in 600 runs. */
const TRACE_1991 = '4bf9219917a8b3c2d1e0f9a8b7c6d5e4';
const TRACEPARENT = { traceparent: `00-${TRACE_1991}-00f067aa0ba902b7-01` };
const stored = async (id: string) => (await db.query<Record<string, Uint8Array | null>>('select first_name, last_name, email, date_of_birth from identity.member_funding_details where party_id = $1', [id])).rows[0]!;
const bytes = (row: Record<string, Uint8Array | null>) => Object.values(row).map((v) => (v ? Buffer.from(v).toString('latin1') : '')).join('|');

beforeAll(async () => {
  db = await createTestDatabase();
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW });
  await app.services.identity.createUser({ partyId: sarah, phone: MOBILE, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  await app.services.identity.createUser({ partyId: dana, phone: '+14155550124', status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  // `lone` gets no session, so has no account row: the case below reads owner details for a member whose row is gone.
  for (const [k, id] of [['sarah', sarah], ['dana', dana]] as const) {
    tokens[k] = (await app.services.tokens.issue({ partyId: id, deviceId: `phone-${k}`, roles: ['member'] })).accessToken;
  }
}, 60_000);
afterAll(async () => db.close());

describe('TST-WAL-002: the funding details', () => {
  it('is 401 without a bearer, and 404 on GET until something is stored', async () => {
    expect((await call(undefined, 'GET')).status).toBe(401);
    expect((await call(undefined, 'PATCH', OWNER)).status).toBe(401);
    expect(await call('sarah', 'GET')).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
  });

  it('stores the four values sealed, answers them back to the caller only, and a second PATCH replaces all but the date of birth', async () => {
    const set = await call('sarah', 'PATCH', { firstName: ' Sarah ', lastName: 'Cohen', email: 'sarah.cohen@example.test', dateOfBirth: '1991-04-17' });
    expect(set).toMatchObject({ status: 200, body: { ...OWNER, updatedAt: NOW.toISOString() } });
    expect((await call('sarah', 'GET')).body).toEqual(set.body);
    const raw = bytes(await stored(sarah));
    for (const v of ['Sarah', 'Cohen', 'example.test', '1991']) expect(raw).not.toContain(v);
    expect((await call('dana', 'GET')).status).toBe(404);

    expect((await call('sarah', 'PATCH', { firstName: 'Sara', lastName: 'Levi', email: 'sara.levi@example.test' })).body).toEqual({ firstName: 'Sara', lastName: 'Levi', email: 'sara.levi@example.test', dateOfBirth: '1991-04-17', updatedAt: NOW.toISOString() });
    expect((await db.query('select 1 from identity.member_funding_details where party_id = $1', [sarah])).rowCount).toBe(1);
    expect(await app.services.fundingDetails.read(sarah)).toEqual({ owner: { firstName: 'Sara', lastName: 'Levi', email: 'sara.levi@example.test', mobile: MOBILE, dateOfBirth: '1991-04-17' } });
  });

  it('does not need T1 KYC, and takes the same date of birth again', async () => {
    expect((await call('sarah', 'PATCH', OWNER)).status).toBe(200);
    expect(await app.services.fundingDetails.read(sarah)).toEqual({ owner: { ...OWNER, mobile: MOBILE } });
  });

  describe('the date of birth is set once (T-2290)', () => {
    const NAME = { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test' };
    const other = { status: 422, body: { code: 'VALIDATION_FAILED', field: 'dateOfBirth', reason: 'already_set' } };
    const auditCount = async () => (await db.query('select 1 from audit.entry')).rowCount;
    /** A new member with a session, by the name `call` takes. */
    const member = async () => {
      const partyId = uuidv7(NOW);
      await app.services.identity.createUser({ partyId, phone: `+1415556${String(1000 + Object.keys(tokens).length)}`, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
      tokens[partyId] = (await app.services.tokens.issue({ partyId, deviceId: 'phone', roles: ['member'] })).accessToken;
      return partyId;
    };
    const onFile = async (id: string) => (await app.services.fundingDetails.read(id))?.owner?.dateOfBirth;

    it('the first date is stored, the same date is taken again, and the other fields stay editable', async () => {
      const m = await member();
      expect((await call(m, 'PATCH', NAME)).status).toBe(200);
      expect(await onFile(m)).toBeUndefined();
      expect((await call(m, 'PATCH', { ...NAME, dateOfBirth: '2012-02-29' })).body).toMatchObject({ dateOfBirth: '2012-02-29' });
      expect((await call(m, 'PATCH', { ...NAME, lastName: 'Second', dateOfBirth: '2012-02-29' })).body).toMatchObject({ lastName: 'Second', dateOfBirth: '2012-02-29' });
      expect((await call(m, 'PATCH', NAME)).body).toMatchObject({ lastName: 'Example', dateOfBirth: '2012-02-29' });
      expect(await onFile(m)).toBe('2012-02-29');
    });

    it('another date is 422 already_set, with nothing written, no audit entry and neither date in the answer', async () => {
      const m = await member();
      await call(m, 'PATCH', { ...NAME, dateOfBirth: '2012-02-29' });
      const [row, entries] = [await stored(m), await auditCount()];
      const r = await call(m, 'PATCH', { ...NAME, firstName: 'Changed', dateOfBirth: '1991-04-17' }, TRACEPARENT);
      expect(r).toMatchObject(other);
      const { traceId: _traceId, ...said } = r.body as { traceId?: string };
      expect(JSON.stringify(said)).not.toMatch(/1991|2012|Changed/);
      expect(await stored(m)).toEqual(row);
      expect(await auditCount()).toBe(entries);
    });

    it('an invitation email alone keeps the date, which is not answered with it, and the owner details that follow cannot change it', async () => {
      const m = await member();
      await call(m, 'PATCH', { ...NAME, dateOfBirth: '2012-02-29' });
      const invited = await call(m, 'PATCH', { inviteEmail: 'noa.parent@example.test' });
      expect(invited).toMatchObject({ status: 200, body: { inviteEmail: 'noa.parent@example.test' } });
      expect(Object.keys(invited.body as object).sort()).toEqual(['inviteEmail', 'updatedAt']);
      expect((await call(m, 'GET')).body).toEqual(invited.body);
      expect(await app.services.fundingDetails.read(m)).toEqual({ inviteEmail: 'noa.parent@example.test' });
      expect(await call(m, 'PATCH', { ...NAME, dateOfBirth: '1991-04-17' })).toMatchObject(other);
      expect((await call(m, 'PATCH', NAME)).body).toMatchObject({ dateOfBirth: '2012-02-29' });
    });

    it('two first dates at once: one is stored and the other refused', async () => {
      const m = await member();
      const dates = ['1991-04-17', '2012-02-29'];
      const rs = await Promise.all(dates.map((dateOfBirth) => call(m, 'PATCH', { ...NAME, dateOfBirth })));
      expect(rs.map((r) => r.status).sort()).toEqual([200, 422]);
      expect(await onFile(m)).toBe(dates[rs.findIndex((r) => r.status === 200)]);
    });

    it('a date that an approved join request stored is not changed either', async () => {
      const m = await member();
      await db.transaction((tx) => app.services.fundingDetails.write(tx, m, parseFundingDetails({ ...NAME, dateOfBirth: '2012-02-29' }, NOW), NOW));
      expect(await call(m, 'PATCH', { ...NAME, dateOfBirth: '1991-04-17' })).toMatchObject(other);
      expect(await onFile(m)).toBe('2012-02-29');
    });
  });

  it('reads `undefined` when nothing is stored, and an invitation email alone as `{ inviteEmail }`', async () => {
    expect(await app.services.fundingDetails.read(dana)).toBeUndefined();
    const set = await call('dana', 'PATCH', { inviteEmail: 'dana.parent@example.test' });
    expect(set).toMatchObject({ status: 200, body: { inviteEmail: 'dana.parent@example.test' } });
    expect(Object.keys(set.body as object).sort()).toEqual(['inviteEmail', 'updatedAt']);
    expect((await call('dana', 'GET')).body).toEqual(set.body);
    expect(await app.services.fundingDetails.read(dana)).toEqual({ inviteEmail: 'dana.parent@example.test' });
    expect(bytes(await stored(dana))).not.toContain('example.test');
    // Owner details then replace the invitation, and the invitation no longer reads.
    await call('dana', 'PATCH', { firstName: 'Dana', lastName: 'Mizrahi', email: 'dana.m@example.test' });
    expect(await app.services.fundingDetails.read(dana)).toEqual({ owner: { firstName: 'Dana', lastName: 'Mizrahi', email: 'dana.m@example.test', mobile: '+14155550124' } });
  });

  it('reads nothing for owner details when the account row is gone (no phone to give)', async () => {
    await app.services.fundingDetails.set(lone, OWNER, NOW);
    expect(await app.services.fundingDetails.read(lone)).toBeUndefined();
  });

  it("`emailOf` opens the member's own email alone; an invitation email, an erased row and no row are `undefined` (T-2097)", async () => {
    const [own, invited, erased] = [uuidv7(NOW), uuidv7(NOW), uuidv7(NOW)];
    const { fundingDetails, pii } = app.services;
    for (const p of [own, erased]) await fundingDetails.set(p, OWNER, NOW);
    await fundingDetails.set(invited, { inviteEmail: 'sarah.parent@example.test' }, NOW);
    const open = vi.spyOn(pii, 'open');
    expect(await fundingDetails.emailOf(own)).toBe(OWNER.email);
    expect(open.mock.calls.map(([, column]) => column)).toEqual(['identity.member_funding_details.email']);
    expect(await fundingDetails.emailOf(invited)).toBeUndefined();
    // The app here keeps its accounts in memory; the erasure needs a row.
    const accounts = new PostgresIdentityRepository(db, pii);
    await accounts.createUser({ partyId: erased, phone: '+14155550129', status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    await accounts.setUserStatus(erased, 'closed');
    await db.query('select identity.erase_closed_party($1::uuid, $2::bytea, $3::bytea)', [erased, randomBytes(32), pii.seal('', 'identity.user_account.phone')]);
    expect(await fundingDetails.emailOf(erased)).toBeUndefined();
    expect(await fundingDetails.emailOf(uuidv7(NOW))).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(1);
    open.mockRestore();
  });

  it('refuses bad input naming the field, changes nothing, and echoes no value', async () => {
    const ok = { firstName: 'Sarah', lastName: 'Cohen', email: 'sarah.cohen@example.test' };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...ok, firstName: '   ' }, 'firstName'],
      [{ ...ok, firstName: 'A'.repeat(81) }, 'firstName'],
      [{ ...ok, firstName: 'Sa\u0000rah' }, 'firstName'],
      [{ ...ok, lastName: '' }, 'lastName'],
      [{ ...ok, lastName: 'Co‮hen' }, 'lastName'],
      [{ ...ok, email: 'not-an-email' }, 'email'],
      [{ ...ok, email: `${'a'.repeat(250)}@example.test` }, 'email'],
      [{ ...ok, dateOfBirth: '1899-12-31' }, 'dateOfBirth'],
      [{ ...ok, dateOfBirth: '2026-11-19' }, 'dateOfBirth'],
      [{ ...ok, dateOfBirth: '2021-02-30' }, 'dateOfBirth'],
      [{ ...ok, dateOfBirth: '17/04/1991' }, 'dateOfBirth'],
      [{ ...ok, inviteEmail: 'x@example.test' }, 'firstName'],
      [{ inviteEmail: 'bad' }, 'inviteEmail'],
      [{ inviteEmail: 'x@example.test', dateOfBirth: '1991-04-17' }, 'dateOfBirth'],
      [{ firstName: 'Sarah', email: 'sarah.cohen@example.test' }, 'lastName'],
      [{}, 'firstName'],
    ];
    for (const [body, field] of cases) {
      const r = await call('sarah', 'PATCH', body, TRACEPARENT);
      expect(r, JSON.stringify(Object.keys(body))).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field } });
      // The trace id is random data (a UUID, or the caller's traceparent): it is not part of what must not echo a value, so it is taken out
      // of the body first. Every other field is held to the same pattern as before.
      const { traceId, ...echoed } = r.body as { traceId?: string };
      expect(traceId, 'the problem body names the trace').toBe(TRACE_1991);
      expect(JSON.stringify(echoed)).not.toMatch(/Cohen|example\.test|1991|2021/);
    }
    expect((await call('sarah', 'GET')).body).toMatchObject({ ...OWNER });
  });

  it('NFC-normalises and trims names', () => {
    const p = parseFundingDetails({ firstName: ' Zoé ', lastName: ' Bar ', email: 'z@example.test' });
    expect(p).toMatchObject({ firstName: 'Zoé', lastName: 'Bar' });
  });

  it('writes an audit entry naming the fields changed and no value', async () => {
    const rows = (await db.query<{ action: string; reason: string; payload: unknown }>(`select action, reason, payload from audit.entry where action = 'member.funding_details.update'`)).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toMatch(/Sarah|Cohen|example\.test|1991|Dana|Mizrahi/);
    expect(rows[0]!.payload).toMatchObject({ fields: expect.any(Array) });
  });

  describe('`write`, for a caller that has its own transaction and audit entry (T-2078)', () => {
    const entries = async () => (await db.query<{ seq: number; actor_id: string; actor_role: string; action: string; subject: string; reason: string; payload: unknown }>('select seq, actor_id, actor_role, action, subject, reason, payload from audit.entry order by seq')).rows;

    it('`set` stores and writes its one entry as before', async () => {
      const party = uuidv7(NOW);
      const before = await entries();
      expect(await app.services.fundingDetails.set(party, OWNER, NOW)).toEqual({ ...OWNER, updatedAt: NOW.toISOString() });
      expect(await app.services.fundingDetails.get(party)).toEqual({ ...OWNER, updatedAt: NOW.toISOString() });
      const added = (await entries()).slice(before.length);
      expect(added).toMatchObject([{ actor_id: party, actor_role: 'member', action: 'member.funding_details.update', subject: party, reason: 'member set their funding details', payload: { fields: ['firstName', 'lastName', 'email', 'dateOfBirth'] } }]);
      expect(added).toHaveLength(1);
    });

    it('`write` stores the same row, sealed under the same columns, replaces an earlier one, and adds no entry', async () => {
      const party = uuidv7(NOW);
      const before = await entries();
      const write = (input: Record<string, unknown>) => db.transaction((tx) => app.services.fundingDetails.write(tx, party, parseFundingDetails(input, NOW), NOW));
      await write({ inviteEmail: 'sarah.parent@example.test' });
      expect(await app.services.fundingDetails.get(party)).toEqual({ inviteEmail: 'sarah.parent@example.test', updatedAt: NOW.toISOString() });
      await write(OWNER);
      expect(await app.services.fundingDetails.get(party)).toEqual({ ...OWNER, updatedAt: NOW.toISOString() });
      const raw = bytes(await stored(party));
      for (const v of ['Sarah', 'Cohen', 'example.test', '1991']) expect(raw).not.toContain(v);
      expect(await entries()).toEqual(before);
    });

    it('`write` is undone with its transaction', async () => {
      const party = uuidv7(NOW);
      const write = db.transaction(async (tx) => {
        await app.services.fundingDetails.write(tx, party, parseFundingDetails(OWNER, NOW), NOW);
        throw new Error('undo');
      });
      await expect(write).rejects.toThrow('undo');
      expect(await stored(party)).toBeUndefined();
    });
  });

  it('migration grants: club_app may select, insert and update the table and nothing else', async () => {
    const priv = async (p: string) => (await db.query<{ ok: boolean }>(`select has_table_privilege('club_app', 'identity.member_funding_details', $1) as ok`, [p])).rows[0]!.ok;
    expect([await priv('select'), await priv('insert'), await priv('update')]).toEqual([true, true, true]);
    expect([await priv('delete'), await priv('truncate'), await priv('references'), await priv('trigger')]).toEqual([false, false, false, false]);
  });

  describe('the member_funding_details_shape check', () => {
    // Raw bytea stand-ins (the check looks at null or not null only). Each insert is its own statement: a failing one aborts a PGlite transaction.
    const insert = (cols: { first?: boolean; last?: boolean; dob?: boolean }) =>
      db.query(
        'insert into identity.member_funding_details (party_id, first_name, last_name, email, date_of_birth, updated_at) values ($1, $2, $3, $4, $5, $6)',
        [uuidv7(NOW), cols.first ? Buffer.from([1]) : null, cols.last ? Buffer.from([1]) : null, Buffer.from([1]), cols.dob ? Buffer.from([1]) : null, NOW],
      );

    it('rejects a first name without a last name', async () => {
      await expect(insert({ first: true })).rejects.toThrow(/member_funding_details_shape/);
    });

    it('rejects a last name without a first name', async () => {
      await expect(insert({ last: true })).rejects.toThrow(/member_funding_details_shape/);
    });

    it('accepts a date of birth beside an email alone: the date stays when an invitation replaces the names (T-2290)', async () => {
      await expect(insert({ dob: true })).resolves.toBeDefined();
    });

    it('accepts an email alone', async () => {
      await expect(insert({})).resolves.toBeDefined();
    });

    it('accepts a whole owner, with and without a date of birth', async () => {
      await expect(insert({ first: true, last: true })).resolves.toBeDefined();
      await expect(insert({ first: true, last: true, dob: true })).resolves.toBeDefined();
    });
  });
});
