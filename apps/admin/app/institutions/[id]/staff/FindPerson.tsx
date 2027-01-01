'use client';
// The person on the Add staff form (T-2334, REQ-ADM-004): found by phone or name and chosen, or the party id pasted as before. The search field
// has no name, so it is no part of the form, and it takes nothing until this script runs; the party id input works without it. Names are
// members' text, shown as text.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { askPeople, canChoose, SEARCH_MAX, type Found, type FoundPerson } from '../../../../src/institutions/find-person.ts';

export function FindPerson({ path, children, after }: { path: string; children: ReactNode; after?: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [found, setFound] = useState<Found | undefined>();
  const [chosen, setChosen] = useState<FoundPerson | undefined>();
  const search = useRef<HTMLInputElement>(null);
  const party = useRef<HTMLInputElement>(null);
  const latest = useRef(0);
  useEffect(() => setReady(true), []);

  const find = async () => {
    const typed = search.current?.value ?? '';
    if (!typed.trim()) return;
    const asked = ++latest.current;
    setFound(undefined);
    const answer = await askPeople(path, typed);
    if (asked === latest.current) setFound(answer);
  };
  const choose = (p: FoundPerson) => {
    if (!canChoose(p) || !party.current) return;
    party.current.value = p.partyId;
    setChosen(p);
  };

  return (
    <>
      <p>
        <label>
          Find by phone or name
          <br />
          <input
            ref={search}
            type="text"
            dir="auto"
            maxLength={SEARCH_MAX}
            autoComplete="off"
            spellCheck={false}
            disabled={!ready}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault(); // Enter here searches; it does not add staff
              void find();
            }}
          />
        </label>{' '}
        <button type="button" disabled={!ready} onClick={() => void find()}>
          Find
        </button>
      </p>
      {found?.kind === 'people' ? (
        <ul aria-label="People found">
          {found.people.map((p) => (
            <li key={p.partyId}>
              <bdi>{p.name}</bdi> · phone ending {p.last4} · <span className={p.status === 'closed' ? 'tag red' : 'tag'}>{p.status}</span> · made {p.made}{' '}
              <button type="button" disabled={!canChoose(p)} onClick={() => choose(p)}>
                Choose
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {found?.kind === 'said' ? (
        <p className="muted" role="status">
          {found.words}
        </p>
      ) : null}
      {found?.kind === 'failed' ? (
        <p className="tag red" role="alert">
          {found.words}
        </p>
      ) : null}
      <div className="grid">
        <label>
          Party id
          <br />
          <input
            ref={party}
            name="partyId"
            maxLength={36}
            required
            autoComplete="off"
            spellCheck={false}
            onInput={(e) => {
              if (e.currentTarget.value !== chosen?.partyId) setChosen(undefined);
            }}
          />
        </label>
        {children}
      </div>
      {after}
      <p>
        <button type="submit" className="primary">
          Add staff
        </button>
        {chosen ? (
          <span role="status" data-testid="chosen-person">
            {' '}
            for <bdi>{chosen.name}</bdi> · phone ending {chosen.last4}
          </span>
        ) : null}
      </p>
    </>
  );
}
