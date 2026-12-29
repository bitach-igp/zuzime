// A staff page whose read fails (T-2204, REQ-ADM-003, REQ-ADM-004, REQ-ADM-007): the page still says what the last action did,
// that it could not be read, and how to load it again. It offers no form.
import { unstable_rethrow } from 'next/navigation';
import { AdminDataError } from '../data/types.ts';

/**
 * The read's answer, or undefined when it could not be made. "Not found", "not allowed", an ended session and Next's own
 * redirect and not-found keep their own answers.
 */
export async function tryRead<T>(read: () => Promise<T>): Promise<{ value: T } | undefined> {
  try {
    return { value: await read() };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof AdminDataError && (e.code === 'NOT_FOUND' || e.code === 'FORBIDDEN')) throw e;
    return undefined;
  }
}

/** The words about the action just made, the same whether or not the page could be read. */
export interface Notices {
  error?: string | undefined;
  done?: string | undefined;
  problems?: readonly string[] | undefined;
}

export function ActionNotices({ error, done, problems = [] }: Notices) {
  return (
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
      {problems.length ? (
        <ul role="alert">
          {problems.map((p) => (
            <li key={p} className="tag red">
              {p}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

type Query = Record<string, string | string[] | undefined>;

/** The line and its link. The link keeps the address's codes, so the words stay if the next read fails too. */
export function ReadFailedLine({ path, query }: { path: string; query: Query }) {
  const kept = new URLSearchParams(Object.entries(query).filter((e): e is [string, string] => typeof e[1] === 'string')).toString();
  return (
    <p className="tag red" role="alert">
      This page could not be read. <a href={kept ? `${path}?${kept}` : path}>Load it again</a>
    </p>
  );
}

export function ReadFailed({ title, path, query, ...notices }: { title: string; path: string; query: Query } & Notices) {
  return (
    <>
      <h1>{title}</h1>
      <ActionNotices {...notices} />
      <ReadFailedLine path={path} query={query} />
    </>
  );
}
