// Who holds a claimed mobile, and who owns a vendor contact (T-2051, REQ-INS-022, REQ-PAY-001), for the two account adapters. Internal
// to `crowded/`. The ledger is written once per key and never changed, so a mobile's history is a chain of entries: the claim under the
// adapter's mobile key (`<k>`), its release (`<k>:released:0`), the next claim (`<k>:claim:1`), its release, and so on. The holder is
// the last claim with no release. No entry holds a mobile: the key is its keyed hash, the value a party id or a subject hash.
import type { ContactDetails, ContactScope } from './contact-accounts.ts';
import { chapterPath, findContact } from './contact-accounts.ts';
import type { KeyLedger } from './institution-banking.ts';
import { isRecord, low } from './map.ts';

const claimKey = (k: string, n: number): string => (n === 0 ? k : `${k}:claim:${n}`);
const releaseKey = (k: string, n: number): string => `${k}:released:${n}`;

export interface MobileState {
  /** The turn of the holder's claim, or of the next claim when nobody holds the mobile. */
  turn: number;
  holder?: string;
  /** True once any claim of this mobile was released. */
  released: boolean;
}

export async function mobileState(ledger: KeyLedger, k: string): Promise<MobileState> {
  for (let turn = 0; ; turn++) {
    const claim = await ledger.get(claimKey(k, turn));
    if (!claim) return { turn, released: turn > 0 };
    if (!(await ledger.get(releaseKey(k, turn)))) return { turn, holder: claim.result as string, released: turn > 0 };
  }
}

/** Insert if absent; a ledger without the atomic form reads, then writes. True when this call stored the entry. */
async function insert(ledger: KeyLedger, k: string, result: string): Promise<boolean> {
  const entry = { body: '', result };
  if (ledger.putIfAbsent) return ledger.putIfAbsent(k, entry);
  if (await ledger.get(k)) return false;
  await ledger.put(k, entry);
  return true;
}

/** Claims the mobile where nobody holds it, and answers who does. */
export async function claimMobile(ledger: KeyLedger, k: string, who: string): Promise<string | undefined> {
  const s = await mobileState(ledger, k);
  if (s.holder !== undefined) return s.holder;
  await insert(ledger, claimKey(k, s.turn), who);
  return (await mobileState(ledger, k)).holder;
}

/** Releases the turn that was looked at, never a later one. False when another call released it first. */
export async function releaseTurn(ledger: KeyLedger, k: string, turn: number, who: string): Promise<boolean> {
  return insert(ledger, releaseKey(k, turn), who);
}

/** One owner for a vendor contact, and so for its account: the first to write it. True when `who` is that owner. */
export async function ownContact(ledger: KeyLedger, k: string, who: string): Promise<boolean> {
  await insert(ledger, k, who);
  return (await ledger.get(k))?.result === who;
}

async function readContact(s: ContactScope, contactId: string): Promise<Record<string, unknown>> {
  const data = (await s.client.get(chapterPath(s.chapterId, `contacts/${contactId}`))).data;
  if (!isRecord(data)) throw s.errors.make('PROVIDER_UNAVAILABLE', 'The funding provider sent an unreadable contact');
  return data;
}

/** True when the vendor's contact carries the caller's names and email: asked before a contact this call did not create is taken for a mobile once released. */
export async function contactIsFor(s: ContactScope, contactId: string, v: ContactDetails): Promise<boolean> {
  const c = await readContact(s, contactId);
  return low(c['firstName']) === low(v.firstName) && low(c['lastName']) === low(v.lastName) && low(c['email']) === low(v.email);
}

/**
 * True while the mobile may not be released: the holder's bound contact carries it, or the vendor lists a contact with it. A vendor that
 * cannot be asked throws.
 */
export async function vendorHoldsMobile(s: ContactScope, boundContactId: string | undefined, mobile: string): Promise<boolean> {
  if (boundContactId !== undefined && (await readContact(s, boundContactId))['mobile'] === mobile) return true;
  return (await findContact(s, mobile)) !== undefined;
}
