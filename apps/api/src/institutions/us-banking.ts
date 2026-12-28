// US banking for an institution (T-0650, REQ-INS-022), behind institutions.usBanking. An institution gets a US account at the
// banking provider in one of two ways, fixed once chosen (changing it is an ops action that appends a row):
// - `institution`: its own US entity (any legal form). The provider entity is created once, the hosted application is opened for the
//   requesting admin's IP, and the status follows the bank's decision.
// - `platform`: a sub-account under the platform company's entity, which Zuz ops onboard once (`usBankingPlatformEntityRef`). There
//   is no form; the unit is approved when it exists. If the provider keeps one pooled account, the institution `sharesPlatformAccount`
//   and has no balance or number of its own to show.
// Outside production one named institution (`sandboxLink`, T-2257) banking as `institution` with nothing linked takes an existing account
// at the bank instead: the account is read, no entity or form is made, and the link is recorded as approved.
//
// Provider ids (the entity or sub-account) live only in ops.external_ref. The status is an insert-only event log: the current status
// is the latest row, and a rejection followed by a new application is a new row. The status follows the provider by the T-0649 webhook
// (`onProviderApplication`, which maps the provider's id back to OUR institution, and ignores one it does not know) and by a poll on GET.
// Money features (collections T-0652, ACH funding T-0653) open only when the provider approved AND the institution's KYB allows
// `us_banking`: `moneyOpen` says so. Names and EINs are not logged; the account is read as its last four digits and a balance.
import { createHash } from 'node:crypto';
import { DomainError, toWire, uuidv7 } from '@zuz/domain';
import { InstitutionBankingError, type ApplicationStatus, type InstitutionBankingPort, type ProviderRegistry } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import { assertNotRestricted } from '../auth/recovery.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { clientIp } from '../client-ip.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler, type HttpRequest } from '../http.ts';
import { institutionStaff, staffStill, type StaffOf } from './staff-role.ts';
import { linkRef } from '../ops/external-ref.ts';
import { findByClaim, putMarker } from '../ops/workflow-marker.ts';
import type { KybGate } from './kyb-gate.ts';

export const US_BANKING_FLAG = 'institutions.usBanking';
const ENTITY_TYPE = 'institution_us_banking';
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const EIN = /^\d{2}-?\d{7}$/;
// Markers of a link under way (write-once rows): the institution's claim and its end, and the entity held for it before the form opens.
const LINK_CLAIM = 'us_banking_link';
const LINK_END = 'us_banking_link_end';
const ENTITY_CLAIM = 'us_banking_entity';
/** How long an unended claim keeps other requests out: a process that stopped holds its institution no longer. */
const LINK_CLAIM_MS = 120_000;

export type UsBankingHolder = 'platform' | 'institution';

export interface UsBankingDeps {
  db: Database;
  flags: FeatureFlags;
  audit: AuditService;
  kyb: KybGate;
  registry: ProviderRegistry;
  /** The platform company's provider entity (approved by ops), for institutions that bank under it. */
  platformEntityRef: () => string | undefined;
  /** T-2257, outside production (the config refuses it elsewhere): the existing account one institution's link attaches. */
  sandboxLink?: UsBankingSandboxLink;
}

export interface UsBankingSandboxLink {
  institutionId: string;
  /** The account holder's id at the bank. */
  accountHolderId: string;
}

/** A link's stored result: `existingAccount` says it attached one (for the audit entry); it is not part of the answer. */
type StoredLink = UsBankingLink & { existingAccount?: true };

interface Latest {
  holder: UsBankingHolder;
  status: ApplicationStatus;
  sharesPlatformAccount: boolean;
}

export interface UsBankingLink {
  status: ApplicationStatus;
  holder: UsBankingHolder;
  sharesPlatformAccount: boolean;
  /** The hosted application, for an institution's own entity that still has to apply. */
  formUrl?: string;
}

export interface UsBankingView {
  status: ApplicationStatus | 'not_linked';
  holder?: UsBankingHolder;
  sharesPlatformAccount?: boolean;
  /** Provider approved and the institution's KYB allows it: collections and funding may open. */
  moneyOpen: boolean;
  last4?: string;
  balance?: { minor: string; currency: string };
}

/** A port failure as the API's closed error set. */
function asDomain(e: unknown): never {
  if (!(e instanceof InstitutionBankingError)) throw e;
  if (e.code === 'VALIDATION_FAILED' || e.code === 'NOT_APPROVED') throw new DomainError('VALIDATION_FAILED', e.code === 'NOT_APPROVED' ? 'The banking account is not ready yet' : e.message);
  if (e.code === 'IDEMPOTENCY_CONFLICT') throw new DomainError('IDEMPOTENCY_CONFLICT', 'That key was used for a different request');
  throw new DomainError('PROVIDER_UNAVAILABLE', 'The banking provider is not available');
}

export class InstitutionUsBanking {
  private readonly d: UsBankingDeps;
  constructor(deps: UsBankingDeps) {
    this.d = deps;
  }

  async requireFlag(): Promise<void> {
    if (!(await this.d.flags.isOn(US_BANKING_FLAG))) throw new DomainError('FEATURE_OFF', 'US banking is not available');
  }

  /**
   * Links (or resumes) the institution's US account. The same key and body answer the same result; nothing is created twice. One request
   * links at a time: it takes the institution's claim in a short transaction, asks the bank with no transaction open, and writes the result
   * in a second one that reads the claim and the institution again. Another request meanwhile is told to try again. A claim whose process
   * stopped is free after `LINK_CLAIM_MS`; the next try goes on with an entity already held, else the bank hears its key again. `check` says the caller may still link: it is read after
   * the bank answered, before anything is written or the form's address is given.
   */
  async link(institutionId: string, actorId: string, rawBody: unknown, key: string, ip: string | undefined, now: Date, check?: (tx: SqlClient) => Promise<void>): Promise<UsBankingLink> {
    await this.requireFlag();
    const body = parseLink(rawBody);
    const hash = sha256(JSON.stringify(body));
    const ledgerKey = `link:${institutionId}:${key}`;
    // Read before the claim: a refusal leaves nothing behind.
    const named = body.holder === 'institution' ? await this.namedAccount(institutionId) : undefined;
    const start = await this.take(institutionId, ledgerKey, hash, body.holder);
    const port = this.d.registry.resolve<InstitutionBankingPort>('institution-banking', start.market);
    let link: UsBankingLink;
    let existingAccount = false;
    if ('prior' in start) {
      // A replay answers the stored result. The hosted form's link is not kept (it is the applicant's to use): the bank is asked for it again.
      const { cur } = start;
      const { existingAccount: attached, ...prior } = start.prior;
      existingAccount = attached === true;
      const ref = await this.refOf(institutionId);
      const open = cur?.holder === 'institution' && (cur.status === 'pending' || cur.status === 'needs_info');
      const form = open && ref && ip ? await port.startApplication({ entityRef: ref.externalId, applicantIp: ip }).catch(asDomain) : undefined;
      if (check) await this.d.db.transaction(check);
      link = { ...prior, ...(cur ? { status: cur.status } : {}), ...(form ? { formUrl: form.formUrl } : {}) };
    } else {
      const { market, cur, seq } = start;
      const provider = this.d.registry.bindingFor('institution-banking', market)?.provider ?? 'simulator';
      // The provider hears our key scoped to the institution: two institutions sending the same key share nothing.
      const scoped = `${institutionId}:${key}`;
      // An institution linked since the account was read is left as it is.
      const attach = cur ? undefined : named;
      existingAccount = attach !== undefined;
      try {
        const write =
          body.holder === 'platform'
            ? await this.askPlatform(institutionId, scoped, cur, port, provider, now)
            : attach !== undefined
              ? await this.takeExisting(institutionId, seq, scoped, attach, provider, now)
              : await this.askOwn(institutionId, seq, scoped, body.usEntity, market, cur, ip, port, provider, now);
        link = await this.d.db.transaction(async (tx) => {
          await this.lockInstitution(tx, institutionId);
          await check?.(tx);
          const taken = await tx.query('select 1 from ops.workflow_marker where kind = $1 and subject_id = $2 and seq > $3', [LINK_CLAIM, institutionId, seq]);
          if (taken.rowCount) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Another request took over linking this account; try again');
          const read = await this.latest(institutionId, tx);
          sameHolder(read, body.holder);
          const out = await write(tx, read);
          await tx.query('insert into org.us_banking_key (key, body_hash, result, created_at) values ($1, $2, $3, $4) on conflict (key) do nothing', [ledgerKey, hash, JSON.stringify({ status: out.status, holder: out.holder, sharesPlatformAccount: out.sharesPlatformAccount, ...(existingAccount ? { existingAccount } : {}) }), now]);
          await this.endClaim(tx, institutionId, seq);
          return out;
        });
      } catch (e) {
        // The claim is let go so the next try starts at once. Should that fail too, it is free after `LINK_CLAIM_MS`.
        await this.endClaim(this.d.db, institutionId, seq).catch(() => undefined);
        throw e;
      }
    }
    await this.d.audit.record({ actorId, actorRole: 'org_admin', action: 'institution.us_banking.link', subject: institutionId, reason: `US banking: ${body.holder}${existingAccount ? ', an existing account attached' : ''}`, payload: { institutionId, holder: body.holder, status: link.status, ...(existingAccount ? { existingAccount } : {}) } }, now);
    return link;
  }

  /**
   * The account the setting names, for the named institution while it has none linked: the bank answered for it as open and its own, and no
   * other institution holds it. Reads only. `undefined` for every other institution, and for one already linked.
   */
  private async namedAccount(institutionId: string): Promise<string | undefined> {
    const link = this.d.sandboxLink;
    if (link?.institutionId !== institutionId || (await this.refOf(institutionId))) return undefined;
    const inst = (await this.d.db.query<{ market: 'IL' | 'US' }>('select market from org.institution where id = $1', [institutionId])).rows[0];
    if (!inst) return undefined;
    const provider = this.d.registry.bindingFor('institution-banking', inst.market)?.provider ?? 'simulator';
    await this.d.registry.resolve<InstitutionBankingPort>('institution-banking', inst.market).account(link.accountHolderId).catch(asDomain);
    const linked = await this.linkedTo(this.d.db, provider, link.accountHolderId);
    const held = await findByClaim(this.d.db, ENTITY_CLAIM, `${provider}:${link.accountHolderId}`);
    if ((linked && !isOurs(linked, institutionId)) || (held !== undefined && held !== institutionId)) throw otherInstitutions();
    return link.accountHolderId;
  }

  /** The first transaction of a link, under the institution's lock: a key already answered, or else the institution's claim. */
  private async take(institutionId: string, ledgerKey: string, hash: string, holder: UsBankingHolder): Promise<{ market: 'IL' | 'US'; cur: Latest | undefined } & ({ prior: StoredLink } | { seq: number })> {
    return this.d.db.transaction(async (tx) => {
      const market = await this.lockInstitution(tx, institutionId);
      const cur = await this.latest(institutionId, tx);
      const prior = (await tx.query<{ body_hash: string; result: StoredLink }>('select body_hash, result from org.us_banking_key where key = $1', [ledgerKey])).rows[0];
      if (prior) {
        if (prior.body_hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 'That key was used for a different request');
        return { market, cur, prior: prior.result };
      }
      sameHolder(cur, holder);
      const underWay = await tx.query(
        `select 1 from ops.workflow_marker c where c.kind = $1 and c.subject_id = $2 and c.created_at > now() - make_interval(secs => $3)
           and not exists (select 1 from ops.workflow_marker e where e.kind = $4 and e.subject_id = c.subject_id and e.seq = c.seq)`,
        [LINK_CLAIM, institutionId, LINK_CLAIM_MS / 1000, LINK_END],
      );
      if (underWay.rowCount) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This account is being linked by another request; try again shortly');
      const seq = (await tx.query<{ seq: number }>('select coalesce(max(seq), 0) + 1 as seq from ops.workflow_marker where kind = $1 and subject_id = $2', [LINK_CLAIM, institutionId])).rows[0]!.seq;
      await putMarker(tx, { kind: LINK_CLAIM, subjectId: institutionId, seq, value: 'asked' });
      return { market, cur, seq };
    });
  }

  private async lockInstitution(tx: SqlClient, institutionId: string): Promise<'IL' | 'US'> {
    const inst = (await tx.query<{ market: 'IL' | 'US' }>('select market from org.institution where id = $1 for update', [institutionId])).rows[0];
    if (!inst) throw new DomainError('NOT_FOUND', 'Institution not found');
    return inst.market;
  }

  private async endClaim(client: SqlClient, institutionId: string, seq: number): Promise<void> {
    await putMarker(client, { kind: LINK_END, subjectId: institutionId, seq, value: 'ended' });
  }

  /** What the bank is asked for a sub-account; answers the write that records it, given the status as read in the writing transaction. */
  private async askPlatform(institutionId: string, key: string, cur: Latest | undefined, port: InstitutionBankingPort, provider: string, now: Date): Promise<Write> {
    if (cur && (await this.refOf(institutionId))) return async (_tx, read) => ({ status: read!.status, holder: 'platform', sharesPlatformAccount: read!.sharesPlatformAccount });
    const platformRef = this.d.platformEntityRef();
    if (!platformRef) throw new DomainError('VALIDATION_FAILED', 'The platform banking account is not set up yet');
    const sub = await port.createSubAccount({ entityRef: platformRef, institutionId, idempotencyKey: key }).catch(asDomain);
    return async (tx) => {
      await this.claimRef(tx, institutionId, provider, sub.subAccountRef);
      const shares = !sub.hasOwnAccountNumber;
      await this.appendIfChanged(tx, institutionId, 'platform', 'approved', 'sub_account', shares, key, now);
      return { status: 'approved', holder: 'platform', sharesPlatformAccount: shares };
    };
  }

  /** What the bank is asked for an institution's own entity: the entity, once, and the hosted form; answers the write that records them. */
  private async askOwn(institutionId: string, seq: number, key: string, usEntity: { legalName: string; ein: string } | undefined, market: 'IL' | 'US', cur: Latest | undefined, ip: string | undefined, port: InstitutionBankingPort, provider: string, now: Date): Promise<Write> {
    const approved: UsBankingLink = { status: 'approved', holder: 'institution', sharesPlatformAccount: false };
    if (cur?.status === 'approved') return async () => approved;
    if (!ip) throw new DomainError('VALIDATION_FAILED', 'The requester\'s IP address is needed to open the application form');
    const existing = await this.refOf(institutionId);
    // An institution has one entity at its bank: one held by an earlier try is gone on with, whatever this request names.
    let entityRef = existing?.externalId ?? (await this.heldRef(institutionId, provider));
    if (!entityRef) {
      const entity = usEntity ?? (market === 'US' ? await this.applicationEntity(institutionId, this.d.db) : undefined);
      if (!entity) throw new DomainError('VALIDATION_FAILED', 'A US entity (legal name and EIN) is needed');
      entityRef = (await port.createEntity({ holder: 'institution', institutionId, legalName: entity.legalName, ein: entity.ein, idempotencyKey: key }).catch(asDomain)).entityRef;
      // Before the hosted form: the provider may hand back an entity another institution already holds (it matches by name).
      await this.holdEntity(institutionId, seq, provider, entityRef);
    }
    const form = await port.startApplication({ entityRef, applicantIp: ip }).catch(asDomain);
    return async (tx, read) => {
      if (!existing) await this.claimRef(tx, institutionId, provider, entityRef);
      if (read?.status === 'approved') return approved;
      const fresh = !read || read.status === 'rejected';
      if (fresh) await this.appendIfChanged(tx, institutionId, 'institution', 'pending', null, false, key, now);
      return { status: fresh ? 'pending' : read.status, holder: 'institution', sharesPlatformAccount: false, formUrl: form.formUrl };
    };
  }

  /** An existing account: held for the institution like a new entity, then recorded as approved. Nothing is made at the bank. */
  private async takeExisting(institutionId: string, seq: number, key: string, externalId: string, provider: string, now: Date): Promise<Write> {
    await this.holdEntity(institutionId, seq, provider, externalId);
    return async (tx) => {
      await this.claimRef(tx, institutionId, provider, externalId);
      await this.appendIfChanged(tx, institutionId, 'institution', 'approved', 'existing_account', false, key, now);
      return { status: 'approved', holder: 'institution', sharesPlatformAccount: false };
    };
  }

  /** The status, polled from the provider while the application is open; the account, once approved. */
  async read(institutionId: string, now: Date): Promise<UsBankingView> {
    await this.requireFlag();
    const cur = await this.latest(institutionId);
    if (!cur) return { status: 'not_linked', moneyOpen: false };
    const ref = await this.refOf(institutionId);
    const inst = (await this.d.db.query<{ market: 'IL' | 'US' }>('select market from org.institution where id = $1', [institutionId])).rows[0];
    if (!ref || !inst) return { status: cur.status, holder: cur.holder, sharesPlatformAccount: cur.sharesPlatformAccount, moneyOpen: false };
    const port = this.d.registry.resolve<InstitutionBankingPort>('institution-banking', inst.market);
    let status = cur.status;
    if (cur.holder === 'institution' && (status === 'pending' || status === 'needs_info')) {
      try {
        const polled = await port.applicationStatus(ref.externalId);
        if (polled !== status) {
          // GET records the provider's word, never user input; it takes the institution's lock so a poll and an event do not both append.
          status = (await this.record(institutionId, 'institution', polled, polled, now)) ?? polled;
        }
      } catch {
        // The provider is unavailable: the last known status stands.
      }
    }
    const view: UsBankingView = { status, holder: cur.holder, sharesPlatformAccount: cur.sharesPlatformAccount, moneyOpen: status === 'approved' && (await this.d.kyb.allows(institutionId, 'us_banking')) };
    if (status === 'approved' && !cur.sharesPlatformAccount) {
      try {
        const a = await port.account(ref.externalId);
        view.last4 = a.last4;
        view.balance = toWire(a.balance);
      } catch {
        // No balance this time; the status is still true.
      }
    }
    return view;
  }

  /**
   * The provider's own word on an application (a T-0649 event, re-read through the port): the provider's id is mapped back to OUR
   * institution here, and one we do not know is ignored. Only an institution's own application has a status to follow.
   */
  async onProviderApplication(entityRef: string, status: ApplicationStatus, now: Date): Promise<void> {
    const r = await this.d.db.query<{ entity_id: string }>('select entity_id from ops.external_ref where entity_type = $1 and external_id = $2', [ENTITY_TYPE, entityRef]);
    const institutionId = r.rows[0]?.entity_id;
    if (institutionId) await this.record(institutionId, 'institution', status, status, now);
  }

  /** The institution's US account as other cards (US funding, fees) need it: who holds it, its status, the provider's id for it, and its market. */
  async account(institutionId: string, client: SqlClient = this.d.db): Promise<{ holder: UsBankingHolder; status: ApplicationStatus; sharesPlatformAccount: boolean; ref?: string; provider?: string; market: 'IL' | 'US' } | undefined> {
    const cur = await this.latest(institutionId, client);
    if (!cur) return undefined;
    const ref = await this.refOf(institutionId, client);
    const inst = (await client.query<{ market: 'IL' | 'US' }>('select market from org.institution where id = $1', [institutionId])).rows[0];
    return inst ? { ...cur, market: inst.market, ...(ref ? { ref: ref.externalId, provider: ref.provider } : {}) } : undefined;
  }

  /** Appends the provider's status if it differs from the latest, under the institution's lock. Answers the status now current. */
  private async record(institutionId: string, holder: UsBankingHolder, status: ApplicationStatus, providerStatus: string, now: Date): Promise<ApplicationStatus | undefined> {
    return this.d.db.transaction(async (tx) => {
      await tx.query('select 1 from org.institution where id = $1 for update', [institutionId]);
      const cur = await this.latest(institutionId, tx);
      if (!cur || cur.holder !== 'institution' || holder !== 'institution') return cur?.status;
      // An attached account may have no application at the bank, which reads as pending: that reading says nothing about it.
      if (status === 'pending' && (await this.isAttached(institutionId, tx))) return cur.status;
      await this.appendIfChanged(tx, institutionId, holder, status, providerStatus, false, null, now);
      return status;
    });
  }

  /** Whether the latest row is the attaching of an existing account (T-2257). */
  private async isAttached(institutionId: string, client: SqlClient): Promise<boolean> {
    const r = await client.query<{ provider_status: string | null }>('select provider_status from org.institution_us_banking_event where institution_id = $1 order by seq desc limit 1', [institutionId]);
    return r.rows[0]?.provider_status === 'existing_account';
  }

  private async latest(institutionId: string, client: SqlClient = this.d.db): Promise<Latest | undefined> {
    const r = await client.query<{ holder: UsBankingHolder; status: ApplicationStatus; shares_platform_account: boolean }>(
      'select holder, status, shares_platform_account from org.institution_us_banking_event where institution_id = $1 order by seq desc limit 1',
      [institutionId],
    );
    const row = r.rows[0];
    return row ? { holder: row.holder, status: row.status, sharesPlatformAccount: row.shares_platform_account } : undefined;
  }

  private async refOf(institutionId: string, client: SqlClient = this.d.db): Promise<{ provider: string; externalId: string } | undefined> {
    const r = await client.query<{ provider: string; external_id: string }>('select provider, external_id from ops.external_ref where entity_type = $1 and entity_id = $2', [ENTITY_TYPE, institutionId]);
    return r.rows[0] ? { provider: r.rows[0].provider, externalId: r.rows[0].external_id } : undefined;
  }

  /**
   * Holds the provider's entity for this institution while its link is under way. The first institution handed an id keeps it: an id held by
   * or linked to another is that institution's (the provider matches organizations by name), and the request is refused.
   */
  private async holdEntity(institutionId: string, seq: number, provider: string, externalId: string): Promise<void> {
    const claim = `${provider}:${externalId}`;
    await putMarker(this.d.db, { kind: ENTITY_CLAIM, subjectId: institutionId, seq, value: 'held', claim });
    const linked = await this.linkedTo(this.d.db, provider, externalId);
    if ((await findByClaim(this.d.db, ENTITY_CLAIM, claim)) !== institutionId || (linked && !isOurs(linked, institutionId))) throw otherInstitutions();
  }

  /** The entity held for this institution at this provider by an earlier try, unless it is linked to another: that one is not ours. */
  private async heldRef(institutionId: string, provider: string): Promise<string | undefined> {
    const prefix = `${provider}:`;
    const held = await this.d.db.query<{ claim: string }>('select claim from ops.workflow_marker where kind = $1 and subject_id = $2 and starts_with(claim, $3) order by seq', [ENTITY_CLAIM, institutionId, prefix]);
    for (const { claim } of held.rows) {
      const externalId = claim.slice(prefix.length);
      const linked = await this.linkedTo(this.d.db, provider, externalId);
      if (!linked || isOurs(linked, institutionId)) return externalId;
    }
    return undefined;
  }

  /** Maps the provider's id to this institution. If the id is already linked elsewhere, nothing is written and the request is refused. */
  private async claimRef(tx: SqlClient, institutionId: string, provider: string, externalId: string): Promise<void> {
    await linkRef(tx, { entityType: ENTITY_TYPE, entityId: institutionId, provider, externalId });
    const linked = await this.linkedTo(tx, provider, externalId);
    if (!linked || !isOurs(linked, institutionId)) throw otherInstitutions();
  }

  private async linkedTo(client: SqlClient, provider: string, externalId: string): Promise<{ entity_id: string; entity_type: string } | undefined> {
    return (await client.query<{ entity_id: string; entity_type: string }>('select entity_id, entity_type from ops.external_ref where provider = $1 and external_id = $2', [provider, externalId])).rows[0];
  }

  /** Appends a status row unless the latest already says it: a repeated event, a second poll, or a racing request adds nothing. */
  private async appendIfChanged(tx: SqlClient, institutionId: string, holder: UsBankingHolder, status: ApplicationStatus, providerStatus: string | null, shares: boolean, key: string | null, now: Date): Promise<void> {
    await tx.query(
      `insert into org.institution_us_banking_event (id, institution_id, holder, status, provider_status, shares_platform_account, idempotency_key, at)
       select $1, $2, $3, $4, $5, $6, $7, $8
       where (select status from org.institution_us_banking_event where institution_id = $2 order by seq desc limit 1) is distinct from $4`,
      [uuidv7(now), institutionId, holder, status, providerStatus, shares, key, now],
    );
  }

  /** A US institution's entity as it applied: its legal name and EIN. */
  private async applicationEntity(institutionId: string, client: SqlClient): Promise<{ legalName: string; ein: string } | undefined> {
    const r = await client.query<{ legal_name: string; registration_number: string }>('select legal_name, registration_number from org.institution_application where institution_id = $1', [institutionId]);
    const a = r.rows[0];
    return a && EIN.test(a.registration_number) ? { legalName: a.legal_name, ein: normaliseEin(a.registration_number) } : undefined;
  }
}

/** The write of a link's result, in the second transaction; `read` is the status as that transaction reads it. */
type Write = (tx: SqlClient, read: Latest | undefined) => Promise<UsBankingLink>;

const isOurs = (ref: { entity_id: string; entity_type: string }, institutionId: string): boolean => ref.entity_type === ENTITY_TYPE && ref.entity_id === institutionId;
const otherInstitutions = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'That US entity is already banked by another institution');

function sameHolder(cur: Latest | undefined, holder: UsBankingHolder): void {
  if (cur && cur.holder !== holder) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This institution is linked the other way; changing it is an ops action');
}

const normaliseEin = (ein: string): string => {
  const digits = ein.replace('-', '');
  return `${digits.slice(0, 2)}-${digits.slice(2)}`;
};

function parseLink(raw: unknown): { holder: UsBankingHolder; usEntity?: { legalName: string; ein: string } } {
  const b = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  if (b['holder'] !== 'platform' && b['holder'] !== 'institution') throw new DomainError('VALIDATION_FAILED', 'holder must be platform or institution');
  const e = b['usEntity'];
  if (e === undefined) return { holder: b['holder'] };
  const u = typeof e === 'object' && e !== null && !Array.isArray(e) ? (e as Record<string, unknown>) : {};
  const legalName = typeof u['legalName'] === 'string' ? u['legalName'].trim() : '';
  if (!legalName || legalName.length > 200 || typeof u['ein'] !== 'string' || !EIN.test(u['ein'])) throw new DomainError('VALIDATION_FAILED', 'usEntity needs a legal name and an EIN (NN-NNNNNNN)');
  return { holder: b['holder'], usEntity: { legalName, ein: normaliseEin(u['ein']) } };
}

export function usBankingHandlers(svc: InstitutionUsBanking, stepUp: StepUpService, staffOf: StaffOf): Record<string, Handler> {
  /** Active staff of this institution with one of the roles. Another institution reads as not found. */
  const own = async (req: HttpRequest, roles: readonly ('admin' | 'finance')[]) => {
    const { principal: p, staff } = await institutionStaff(req, staffOf);
    const institutionId = req.params['id'] ?? '';
    if (!staff || staff.institutionId !== institutionId) throw new DomainError('NOT_FOUND', 'Institution not found');
    if (!(roles as readonly string[]).includes(staff.role)) throw new DomainError('FORBIDDEN', roles.length === 1 ? 'Only institution admins link the US account' : 'Only finance staff and admins read the US account');
    return { institutionId, partyId: p.partyId };
  };
  return {
    createInstitutionUsBanking: route(async (req) => {
      await svc.requireFlag();
      const { institutionId, partyId } = await own(req, ['admin']);
      await requireStepUp(stepUp, req);
      assertNotRestricted(requirePrincipal(req), 'new_payee', req.now);
      // The row again, in the transaction that writes the link.
      const still = (tx: SqlClient) => staffStill(staffOf, partyId, institutionId, ['admin'], () => new DomainError('NOT_FOUND', 'Institution not found'), tx);
      return created(await svc.link(institutionId, partyId, req.body, requireIdempotencyKey(req), clientIp(req), req.now, still));
    }),
    getInstitutionUsBanking: route(async (req) => {
      await svc.requireFlag();
      const { institutionId } = await own(req, ['admin', 'finance']);
      return ok(await svc.read(institutionId, req.now));
    }),
  };
}
