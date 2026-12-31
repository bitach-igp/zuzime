// A09 new institution (T-1800, REQ-ADM-004): a Zuz admin names an institution, the country it is registered in and why. The form carries its
// attempt key, the Idempotency-Key, so pressing twice makes one institution. Anyone else reads that only admins create them.
import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { canCreateInstitution, COUNTRIES, COUNTRY_FIXED_WORDS, COUNTRY_LABEL, COUNTRY_PLACEHOLDER, NEW_CONFLICT_WORDS } from '../../../src/institutions/view.ts';
import { currentActor } from '../../../src/ui/actor.ts';

export default async function NewInstitutionPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const actor = await currentActor();
  return (
    <>
      <p>
        <Link href="/institutions">← Institutions</Link>
      </p>
      <h1>New institution</h1>
      {sp['error'] === 'CONFLICT' ? (
        <p className="tag red" role="alert">
          {NEW_CONFLICT_WORDS}
        </p>
      ) : null}
      {canCreateInstitution(actor) ? (
        <form method="post" action="/institutions/new/actions" className="card" aria-label="New institution">
          <input type="hidden" name="key" value={randomUUID()} />
          <div className="grid">
            <label>
              Name
              <br />
              <input name="name" dir="auto" maxLength={120} required />
            </label>
            <label>
              {COUNTRY_LABEL}
              <br />
              <select name="market" defaultValue="" required>
                <option value="" disabled>
                  {COUNTRY_PLACEHOLDER}
                </option>
                {COUNTRIES.map((c) => (
                  <option key={c.market} value={c.market}>
                    {c.words}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Reason
              <br />
              <input name="reason" dir="auto" maxLength={500} required />
            </label>
          </div>
          <p className="muted">{COUNTRY_FIXED_WORDS}</p>
          <p>
            <button type="submit" className="primary">
              Create institution
            </button>{' '}
            <span className="muted">No money moves until its KYB is approved.</span>
          </p>
        </form>
      ) : (
        <p className="muted">Only admins create institutions.</p>
      )}
    </>
  );
}
