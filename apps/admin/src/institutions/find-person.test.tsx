// @vitest-environment jsdom
// TST-ADM-004 (T-2334, REQ-ADM-004): an admin finds the person to give an institution role to by phone or roster name, on the Staff page. How a
// phone may be typed, what each result shows, that the chosen id is the one sent, that only an admin gets the field and an answer, that what is
// typed travels in a request body and reaches no log line. The component, the route and the page run against the in-memory data.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { FindPerson } from '../../app/institutions/[id]/staff/FindPerson.tsx';
import { POST } from '../../app/institutions/[id]/staff/find/route.ts';
import StaffPage from '../../app/institutions/[id]/staff/page.tsx';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, type AdminData, type CustomerSummary } from '../data/types.ts';
import { foundPerson, NO_MATCH_WORDS, PART_NUMBER_WORDS, wanted } from './find-person.ts';

const held = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'adm-1', roles: ['admin'] } as { subject: string; roles: readonly string[] } }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => held.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => held.actor }));

const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const NOA = '01932e5a-0000-7000-8000-000000000001';
const PATH = `/institutions/${YESHIVA}/staff/find`;

const person = (n: number, over: Partial<CustomerSummary> = {}): CustomerSummary => ({ partyId: `01932e5a-0000-7000-8000-00000000010${n}`, displayName: `Person ${n}`, phone: `•••• 000${n}`, status: 'active', locale: 'en', mode: 'member', createdAt: `2026-11-0${n}T09:00:00Z`, ...over });

let data: AdminData;
let search: MockInstance<AdminData['searchCustomers']>;
/** What the browser sent. The stub hands each request to the real route. */
let sent: { url: string; method: string | undefined; body: string }[] = [];
const send = vi.fn(async (url: string, init: RequestInit = {}) => {
  sent.push({ url, method: init.method, body: String(init.body) });
  return POST(new Request(`https://admin.example${url}`, { method: init.method ?? 'GET', body: String(init.body), headers: { 'content-type': 'application/x-www-form-urlencoded' } }));
});
const post = (q: string) => POST(new Request(`https://admin.example${PATH}`, { method: 'POST', body: new URLSearchParams({ q }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } }));

beforeEach(() => {
  data = memoryAdminData();
  held.data = data;
  held.actor = { subject: 'adm-1', roles: ['admin'] };
  search = vi.spyOn(data, 'searchCustomers');
  sent = [];
  send.mockClear();
  vi.stubGlobal('fetch', send);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('what was typed, read as a phone or as a name', () => {
  it.each([
    ['0501234567', '+972501234567'],
    ['050-123-4567', '+972501234567'],
    ['050 123 4567', '+972501234567'],
    ['050.123.4567', '+972501234567'],
    ['(050) 123-4567', '+972501234567'],
    ['[050] 1234567', '+972501234567'],
    ['  050–123‑4567  ', '+972501234567'],
    ['‏050 123 4567‎', '+972501234567'],
    ['+972501234567', '+972501234567'],
    ['+972 50-123-4567', '+972501234567'],
    ['+972 (0)50 123 4567', '+972501234567'],
    ['00972501234567', '+972501234567'],
    ['00 972 50 123 4567', '+972501234567'],
    ['+972 3 123 4567', '+97231234567'],
    ['2125550123', '+12125550123'],
    ['(212) 555-0123', '+12125550123'],
    ['212.555.0123', '+12125550123'],
    ['+1 212 555 0123', '+12125550123'],
    ['001 212 555 0123', '+12125550123'],
    ['+44 20 7946 0958', '+442079460958'],
  ])('%j is the whole number %s', (typed, e164) => {
    expect(wanted(typed)).toEqual({ kind: 'search', q: e164 });
  });

  it.each(['4567', '050123456', '05012345678', '972501234567', '12125550123', '+97250', '+972 50 123', '+1 212 555', '+1 212 555 01234', '00972', '+0501234567', '+1234567890123456'])('%j is part of a number: nothing is searched for', (typed) => {
    expect(wanted(typed)).toEqual({ kind: 'part_number' });
  });

  it.each(['Noa', 'נועה כהן', 'Mary-Jane O. (Cohen)', 'noa@example.com', NOA, '050 123 456x', '12+3', 'Noa 0501234567'])('%j is not a number: it is searched for as typed', (typed) => {
    expect(wanted(` ${typed} `)).toEqual({ kind: 'search', q: typed });
  });

  it('nothing typed is nothing to search for', () => {
    expect(wanted('   ')).toEqual({ kind: 'nothing' });
  });
});

describe('the route', () => {
  it('answers an admin with the name, the last four digits, the state and the day, not cached', async () => {
    const res = await post('050-123 4567');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ people: [{ partyId: NOA, name: 'Noa Example', last4: '4567', status: 'active', made: '2026-10-01' }] });
    expect(text).not.toContain('+972501234567');
    expect(text).not.toContain('noa@example.com');
    expect(search.mock.calls).toEqual([['+972501234567']]);
  });

  it('takes the last four digits from a number the API has already masked', () => {
    expect(foundPerson(person(3)).last4).toBe('0003');
  });

  it.each(['ops', 'finance', 'compliance', 'support'])('answers the %s role 403, not cached, and asks the API nothing', async (role) => {
    held.actor = { subject: `${role}-1`, roles: [role] };
    const res = await post('0501234567');
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).not.toContain('Noa');
    expect(search).not.toHaveBeenCalled();
  });

  it('says a part of a number is not searched for, and asks the API nothing', async () => {
    const res = await post('050 123');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ partNumber: true });
    expect(search).not.toHaveBeenCalled();
  });

  it('refuses nothing typed and more than the API takes', async () => {
    for (const q of ['', '   ', 'a'.repeat(201)]) {
      const res = await post(q);
      expect(res.status).toBe(422);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(search).not.toHaveBeenCalled();
  });

  it('writes neither what is typed nor what is found to a log line, whether the search answers or fails', async () => {
    const lines: unknown[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) vi.spyOn(console, m).mockImplementation((...a) => void lines.push(a));
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, 'write').mockImplementation((chunk) => (lines.push(chunk), true));
    await post('050 123 4567');
    await post('Noa');
    await post('12 34');
    for (const [thrown, status] of [
      [new AdminDataError('CONFLICT', 'Noa 0501234567', 'rate'), 429],
      [new AdminDataError('UNAVAILABLE', 'Noa 0501234567'), 503],
      [new AdminDataError('FORBIDDEN', 'Noa 0501234567'), 403],
      [new Error('GET /admin/customers?q=Noa failed'), 503],
    ] as const) {
      search.mockRejectedValueOnce(thrown);
      const res = await post('Noa');
      expect(res.status).toBe(status);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.text()).not.toMatch(/Noa|4567/);
    }
    expect(lines).toEqual([]);
  });
});

/** The component inside the add form, as the page puts it. */
function inForm() {
  const onSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
  render(
    <form aria-label="Add staff" onSubmit={onSubmit}>
      <FindPerson path={PATH}>
        <input name="reason" aria-label="Reason" />
      </FindPerson>
    </form>,
  );
  const form = screen.getByRole<HTMLFormElement>('form', { name: 'Add staff' });
  const field = screen.getByLabelText<HTMLInputElement>('Find by phone or name');
  const party = screen.getByLabelText<HTMLInputElement>('Party id');
  const find = (text: string) => {
    fireEvent.change(field, { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
  };
  return { form, field, party, find, onSubmit };
}
const results = () => screen.findByRole('list', { name: 'People found' });
const chosen = () => screen.queryByTestId('chosen-person')?.textContent;

describe('the field on the Add staff form', () => {
  it('sends the text in the body of a request, never in its address', async () => {
    const { find, field } = inForm();
    find('050 123 4567');
    await results();
    expect(sent).toEqual([{ url: PATH, method: 'POST', body: 'q=050+123+4567' }]);
    expect(field.getAttribute('name')).toBeNull();
    expect(window.location.href).not.toMatch(/050|4567/);
  });

  it('shows one result with its name, last four digits, state and day, and choosing it fills the person in', async () => {
    const { find, form, party } = inForm();
    find('0501234567');
    const row = within(await results()).getByRole('listitem');
    for (const said of ['Noa Example', '4567', 'active', '2026-10-01']) expect(row.textContent).toContain(said);
    expect(chosen()).toBeUndefined();
    fireEvent.click(within(row).getByRole('button', { name: 'Choose' }));
    expect(party.value).toBe(NOA);
    expect(new FormData(form).get('partyId')).toBe(NOA);
    expect(chosen()).toContain('Noa Example');
    expect(chosen()).toContain('4567');
    // Beside the button that gives the role.
    expect(screen.getByTestId('chosen-person').parentElement).toBe(screen.getByRole('button', { name: 'Add staff' }).parentElement);
    // The search text is no field of the add form.
    expect([...new FormData(form).keys()]).toEqual(['partyId', 'reason']);
  });

  it('shows several results, and the chosen one is the id sent', async () => {
    search.mockResolvedValue([person(1), person(2), person(3)]);
    const { find, form } = inForm();
    find('Person');
    const rows = within(await results()).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Choose' }));
    expect(new FormData(form).get('partyId')).toBe(person(2).partyId);
    expect(chosen()).toContain('Person 2');
    fireEvent.click(within(rows[2]!).getByRole('button', { name: 'Choose' }));
    expect(new FormData(form).get('partyId')).toBe(person(3).partyId);
    expect(chosen()).toContain('Person 3');
  });

  it('shows a closed account and does not let it be chosen', async () => {
    search.mockResolvedValue([person(1, { status: 'closed' }), person(2, { status: 'restricted' })]);
    const { find, party } = inForm();
    find('Person');
    const [closed, open] = within(await results()).getAllByRole('listitem');
    expect(closed!.textContent).toContain('closed');
    const button = within(closed!).getByRole<HTMLButtonElement>('button', { name: 'Choose' });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(party.value).toBe('');
    expect(chosen()).toBeUndefined();
    expect(within(open!).getByRole<HTMLButtonElement>('button', { name: 'Choose' }).disabled).toBe(false);
  });

  it('says on no match what can be found today', async () => {
    const { find } = inForm();
    find('Nobody');
    await screen.findByText(NO_MATCH_WORDS);
    for (const said of ['No match', 'whole phone number', 'roster', 'makes one in the app']) expect(NO_MATCH_WORDS).toContain(said);
  });

  it('says a whole number is needed', async () => {
    const { find } = inForm();
    find('050 123');
    await screen.findByText(PART_NUMBER_WORDS);
    expect(search).not.toHaveBeenCalled();
  });

  it('sends a name as text, right to left included, and shows markup in a name as text', async () => {
    search.mockResolvedValue([person(1, { displayName: 'נועה <img src=x>' })]);
    const { find, field } = inForm();
    expect(field.getAttribute('dir')).toBe('auto');
    find('נועה כהן');
    const row = within(await results()).getByRole('listitem');
    expect(search.mock.calls).toEqual([['נועה כהן']]);
    expect(row.querySelector('bdi')!.textContent).toBe('נועה <img src=x>');
    expect(row.querySelector('img')).toBeNull();
  });

  it('searches on Enter without sending the add form', async () => {
    const { field, onSubmit } = inForm();
    fireEvent.change(field, { target: { value: 'Noa' } });
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false); // the browser's own submit is prevented
    await results();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('takes a pasted party id, and drops the shown name when the id is no longer the chosen one', async () => {
    const { find, form, party } = inForm();
    fireEvent.change(party, { target: { value: person(2).partyId } });
    expect(new FormData(form).get('partyId')).toBe(person(2).partyId);
    expect(chosen()).toBeUndefined();
    find('Noa');
    fireEvent.click(within(await results()).getByRole('button', { name: 'Choose' }));
    expect(chosen()).toContain('Noa Example');
    fireEvent.input(party, { target: { value: person(2).partyId } });
    expect(chosen()).toBeUndefined();
  });

  it('shows the answer to the latest search only', async () => {
    let late: (v: CustomerSummary[]) => void = () => {};
    search.mockImplementationOnce(() => new Promise((resolve) => (late = resolve))).mockResolvedValueOnce([person(2)]);
    const { find } = inForm();
    find('first');
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    find('second');
    await screen.findByText('Person 2');
    late([person(1)]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Person 1')).toBeNull();
    expect(screen.getByText('Person 2')).toBeTruthy();
  });

  it('says why when the session ended, the role may not search or there were too many tries', async () => {
    const { find } = inForm();
    const signedOut = Response.json({ people: [] });
    Object.defineProperty(signedOut, 'redirected', { value: true });
    for (const [answer, said] of [[signedOut, 'sign in'], [new Response('', { status: 403 }), 'Only admins'], [new Response('', { status: 429 }), 'Too many tries']] as const) {
      send.mockImplementationOnce(async () => answer);
      find('Noa');
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(said));
      expect(screen.queryByText(NO_MATCH_WORDS)).toBeNull();
    }
  });

  it('says so when the search cannot be made, and offers the party id', async () => {
    const { find } = inForm();
    for (const answer of [() => Promise.reject(new Error('offline')), async () => new Response('x', { status: 500 }), async () => Response.json({}, { status: 200 })]) {
      send.mockImplementationOnce(answer);
      find('Noa');
      expect((await screen.findByRole('alert')).textContent).toContain('paste the party id');
      expect(screen.queryByRole('list', { name: 'People found' })).toBeNull();
    }
  });
});

describe('the Staff page', () => {
  const page = async () => renderToStaticMarkup(await StaffPage({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve({}) }));

  it('gives an admin the field, and the party id input that works without the script', async () => {
    const html = await page();
    expect(html).toContain('Find by phone or name');
    expect(html).toContain('maxLength="36"');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const form = doc.querySelector('form[aria-label="Add staff"]')!;
    expect(form.getAttribute('method')).toBe('post');
    expect([...form.querySelectorAll('[name]')].map((e) => e.getAttribute('name')).filter((n) => n !== 'leavesNoAdmin')).toEqual(['action', 'key', 'partyId', 'role', 'reason']);
    expect(form.querySelector('input[name="partyId"]')!.hasAttribute('disabled')).toBe(false);
    // Until the script runs the search field takes nothing.
    expect(form.querySelector('input:not([name])')!.hasAttribute('disabled')).toBe(true);
  });

  it.each(['ops', 'finance', 'compliance', 'support'])('gives the %s role no field', async (role) => {
    held.actor = { subject: `${role}-1`, roles: [role] };
    const html = await page();
    expect(html).not.toContain('Find by phone or name');
    expect(html).not.toContain('maxLength="36"');
  });
});
