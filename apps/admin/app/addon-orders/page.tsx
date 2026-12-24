// Add-on orders (T-1841, REQ-MKT-001, REQ-ADM-005): one market's orders, newest first, filtered by state, kind and member. A first
// visit shows the eSIM orders with no known outcome when there are any. The member is a party id; Customer 360 has the person.
import { getAdminData } from '../../src/data/index.ts';
import { AdminDataError } from '../../src/data/types.ts';
import { ADDON_ORDERS_HREF, at, filterFrom, KIND_WORDS, listErrorWords, listHref, memberIdProblem, openList, orderHref, STATE_WORDS, type OpenedList } from '../../src/addons/view.ts';
import { money$ } from '../../src/institutions/view.ts';
import { currentActor } from '../../src/ui/actor.ts';

export default async function AddonOrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const actor = await currentActor();
  const data = await getAdminData();
  const asked = filterFrom(sp);
  const problem = memberIdProblem(asked);
  let opened: OpenedList | undefined;
  let unread: string | undefined;
  if (!problem) {
    try {
      opened = await openList(sp, (filter, cursor) => data.listAddonOrders(filter, cursor, actor));
    } catch (e) {
      if (!(e instanceof AdminDataError)) throw e;
      unread = listErrorWords(e.code);
    }
  }
  const filter = opened?.filter ?? asked;
  const market = opened?.page.market ?? filter.market ?? 'IL';
  const markets = opened?.page.markets ?? [market];
  const finance = actor.roles.includes('finance');
  return (
    <>
      <h1>Add-on orders</h1>
      <form method="get" action={ADDON_ORDERS_HREF} className="card">
        <label>
          Market{' '}
          <select name="market" defaultValue={market}>
            {markets.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          State{' '}
          <select name="state" defaultValue={filter.state ?? ''}>
            <option value="">All</option>
            {Object.entries(STATE_WORDS).map(([value, words]) => (
              <option key={value} value={value}>
                {words}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          Kind{' '}
          <select name="kind" defaultValue={filter.kind ?? ''}>
            <option value="">All</option>
            {Object.entries(KIND_WORDS).map(([value, words]) => (
              <option key={value} value={value}>
                {words}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          Member id <input name="memberPartyId" maxLength={36} defaultValue={filter.memberPartyId ?? ''} />
        </label>{' '}
        <button type="submit">Filter</button>
      </form>
      {problem || unread ? (
        <p className="tag red" role="alert">
          {problem ?? unread}
        </p>
      ) : null}
      {opened ? (
        <>
          {opened.unknownOnly ? (
            <p className="muted">
              Showing the {market} eSIM orders sent to the vendor with no outcome yet. <a href={listHref({ market })}>Show all orders</a>
            </p>
          ) : null}
          <table>
            <thead>
              <tr>
                <th>State</th>
                <th>Ordered</th>
                <th>Kind</th>
                <th>Product</th>
                <th>Member</th>
                <th>Price</th>
                <th>Credit applied</th>
                {finance ? <th>Cost</th> : null}
              </tr>
            </thead>
            <tbody>
              {opened.page.items.map((o) => (
                <tr key={o.id}>
                  <td>
                    <a href={orderHref(o.id)}>{STATE_WORDS[o.state]}</a>
                  </td>
                  <td>{at(o.createdAt)}</td>
                  <td>{KIND_WORDS[o.kind]}</td>
                  <td>
                    {o.sku} × {o.quantity}
                  </td>
                  <td>
                    <a href={`/customers/${encodeURIComponent(o.memberPartyId)}`}>{o.memberPartyId}</a>
                  </td>
                  <td>{money$(o.price)}</td>
                  <td>{money$(o.creditApplied)}</td>
                  {finance ? <td>{o.cost ? money$(o.cost) : '—'}</td> : null}
                </tr>
              ))}
              {opened.page.items.length === 0 ? (
                <tr>
                  <td colSpan={finance ? 8 : 7} className="muted">
                    No orders match.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
          {opened.page.nextCursor ? <a href={listHref(filter, opened.page.nextCursor)}>Older orders</a> : null}
        </>
      ) : null}
    </>
  );
}
