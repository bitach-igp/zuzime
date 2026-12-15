// My passkeys (T-1501, REQ-AUTH-009, ADR-020 section 5): the signed-in staff member's own passkeys, a button to add a backup passkey or security key,
// and Remove on each (disabled on the last one, with the reason). There is no way to remove the last: lose all of them and a second admin re-enrols you.
import { PasskeyError } from '../../../src/account/passkeys-api.ts';
import { currentPasskeysApi } from '../../../src/account/passkeys-server.ts';
import { doneWords, errorWords, passkeysModel, type PasskeyItem } from '../../../src/account/passkeys-view.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { AddPasskey } from './AddPasskey.tsx';

export default async function PasskeysPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  await currentActor();
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  let items: PasskeyItem[] = [];
  let unavailable: string | undefined;
  try {
    items = await (await currentPasskeysApi()).list();
  } catch (e) {
    unavailable = e instanceof PasskeyError && e.kind === 'unavailable' ? errorWords('UNAVAILABLE') : 'Your passkeys could not be loaded. Try again.';
  }
  const model = passkeysModel(items);
  const error = errorWords(one('error'));
  const done = doneWords(one('done'));
  return (
    <>
      <h1>My passkeys</h1>
      <p className="muted">The passkeys and security keys that sign you in to this console. Keep at least two: a lost passkey cannot be recovered on your own.</p>
      {unavailable ? (
        <p className="tag red" role="alert">
          {unavailable}
        </p>
      ) : (
        <>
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
          {model.advice ? (
            <p className="tag amber" role="status" data-testid="passkeys-advice">
              {model.advice}
            </p>
          ) : null}
          <table>
            <thead>
              <tr>
                <th>Passkey</th>
                <th>Added</th>
                <th>Last used</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {model.rows.map((r) => (
                <tr key={r.hint} data-testid={`passkey-${r.hint}`}>
                  <td>{r.label}</td>
                  <td>{r.added}</td>
                  <td>{r.lastUsed}</td>
                  <td>
                    <form method="post" action={r.action}>
                      <button type="submit" disabled={!r.removable} title={r.reason}>
                        Remove
                      </button>
                      {r.reason ? <span className="muted"> {r.reason}</span> : null}
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2>Add a passkey or security key</h2>
          <p className="muted">You confirm with a current passkey first, then your device or key creates the new one.</p>
          <AddPasskey />
        </>
      )}
    </>
  );
}
