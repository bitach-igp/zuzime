// Phone opt-outs (T-1805, REQ-CMP-002): a stranger who asks not to be texted by an invite. Compliance records one number; the
// list keeps no readable number, so there is nothing to show here. The API's role and flag checks are the gate.
import Link from 'next/link';
import { unstable_rethrow } from 'next/navigation';
import { canRecordOptOut, optOutDoneWords, optOutErrorWords, PHONE_PROBLEM_WORDS } from '../../../src/compliance/forms.ts';
import { getAdminData } from '../../../src/data/index.ts';
import { currentActor } from '../../../src/ui/actor.ts';

/** Whether the recording route is switched off; any failure to read the flag leaves the form, and the API answers for itself. */
async function switchedOff(): Promise<boolean> {
  try {
    const flag = await (await getAdminData()).getFlag('phase1.phoneOptOut');
    return flag?.on === false;
  } catch (e) {
    // Next's own redirect and not-found pass through.
    unstable_rethrow(e);
    return false;
  }
}

export default async function OptOutsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const actor = await currentActor();
  const header = (
    <>
      <p>
        <Link href="/compliance">← Compliance</Link>
      </p>
      <h1>Phone opt-outs</h1>
    </>
  );
  if (!canRecordOptOut(actor)) {
    return (
      <>
        {header}
        <p className="muted">Only Zuz compliance records phone opt-outs.</p>
      </>
    );
  }
  const one = (key: string) => (typeof sp[key] === 'string' ? sp[key] : undefined);
  const error = optOutErrorWords(one('error'));
  const done = optOutDoneWords(one('done'));
  const off = await switchedOff();
  return (
    <>
      {header}
      {error ? (
        <p className="tag red" role="alert">
          {error}
        </p>
      ) : null}
      {done ? (
        <p className="tag green" role="status">
          {done}
        </p>
      ) : null}
      {one('problem') === 'phone' ? (
        <p className="tag red" role="alert">
          {PHONE_PROBLEM_WORDS}
        </p>
      ) : null}
      {off ? (
        <p className="muted">Recording phone opt-outs is not available now. Numbers already on the list are still never texted.</p>
      ) : (
        <form method="post" action="/compliance/opt-outs/actions" className="card" aria-label="Record a phone opt-out">
          <input type="hidden" name="action" value="record" />
          <label>
            Phone number, in international form
            <br />
            <input name="phone" type="tel" dir="ltr" placeholder="+972501234567" autoComplete="off" maxLength={30} required />
          </label>
          <p className="muted">A number on the list is never texted by an invite.</p>
          <button type="submit" className="primary">
            Record opt-out
          </button>
        </form>
      )}
    </>
  );
}
