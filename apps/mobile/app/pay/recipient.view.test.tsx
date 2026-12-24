// @vitest-environment jsdom
// T-1753 (REQ-PAY-001): the scan and contacts buttons on pay home and the recipient screen follow what the
// device offers, in English and Hebrew; typing a phone number or a member id works either way.
// T-1921 (REQ-PAY-013, REQ-PAY-014): each button also needs its flag; each state has its words in both languages.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PayApi, PaymentRequest } from '../../src/api.ts';
import type { Camera, Contacts, ContactsResult, ScanResult } from '../../src/device.ts';
import { OpenerProvider, recordingOpener } from '../../src/linking.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { PayHomeView } from './index.tsx';
import { createPayModel } from './pay.model.ts';
import { RecipientView } from './recipient.tsx';

afterEach(cleanup);
const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const CAMERA: Camera = { scanOnce: async () => ({ status: 'denied' }) };
const CONTACTS: Contacts = { pickOne: async () => ({ status: 'denied' }) };
const ON = { 'p2p.scanCode': true, 'p2p.contactPick': true };
const scanning = (r: ScanResult): Camera => ({ scanOnce: async () => r });
const picking = (r: ContactsResult): Contacts => ({ pickOne: async () => r });

type Offered = { camera?: Camera; contacts?: Contacts };
const DEVICES: [string, Offered][] = [
  ['neither', {}],
  ['a camera only', { camera: CAMERA }],
  ['contacts only', { contacts: CONTACTS }],
  ['both', { camera: CAMERA, contacts: CONTACTS }],
];

function mount(locale: Locale, view: 'home' | 'recipient', offered: Offered, features: Record<string, boolean> = ON, opener = recordingOpener(), requests: PaymentRequest[] = []) {
  const unused = async () => {
    throw new Error('not used');
  };
  const api: PayApi = {
    lastRecipientContext: unused,
    organizations: unused,
    listAccounts: async () => ({ items: [] }),
    listRequests: async () => ({ items: requests }),
    resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }),
    preview: unused,
    send: unused,
    cancelTransfer: unused,
    createRequest: unused,
    createSplit: unused,
    payRequest: unused,
    declineRequest: unused,
    cancelRequest: unused,
  };
  const router = memoryRouter('/pay');
  const model = createPayModel({ pay: api, router, newKey: () => 'k', now: () => new Date(), me: ME, locale, capabilities: async () => ({ features }), ...offered });
  render(
    <RouterProvider value={router}>
      <OpenerProvider value={opener}>
        <LocaleProvider value={locale}>{view === 'home' ? <PayHomeView model={model} me={ME} /> : <RecipientView model={model} />}</LocaleProvider>
      </OpenerProvider>
    </RouterProvider>,
  );
  return router;
}
const tap = async (testId: string) => act(async () => void fireEvent.click(screen.getByTestId(testId)));

describe.each(['en', 'he'] as const)('scan and contacts follow the device (T-1753, %s)', (locale) => {
  it.each(DEVICES)('the recipient screen with %s', async (_name, offered) => {
    mount(locale, 'recipient', offered);
    await act(async () => undefined);
    expect(screen.queryByTestId('recipient-scan') !== null).toBe(offered.camera !== undefined);
    expect(screen.queryByTestId('recipient-contacts') !== null).toBe(offered.contacts !== undefined);
  });

  it.each(DEVICES)('pay home with %s', async (_name, offered) => {
    mount(locale, 'home', offered);
    await act(async () => undefined);
    expect(screen.queryByTestId('pay-scan') !== null).toBe(offered.camera !== undefined);
    for (const id of ['pay-request', 'pay-split', 'pay-qr', 'pay-inbox']) expect(screen.getByTestId(id)).toBeTruthy();
  });

  it.each([
    ['a phone number', '+972 50 000 0002'],
    ['a member id', BOB],
  ])('with neither, %s typed into the field goes on with Continue', async (_name, typed) => {
    const router = mount(locale, 'recipient', {});
    fireEvent.change(screen.getByTestId('recipient-input'), { target: { value: typed } });
    await tap('recipient-continue');
    expect(router.current()).toBe(`/pay/amount?to=${BOB}&amount=&currency=ILS`);
  });

  it('a denied permission shows its sentence', async () => {
    mount(locale, 'recipient', { camera: CAMERA, contacts: CONTACTS });
    await act(async () => undefined);
    await tap('recipient-scan');
    expect(screen.getByTestId('recipient-error').textContent).toContain(COPY[locale]['pay.recipient.cameraDenied']);
    await tap('recipient-contacts');
    expect(screen.getByTestId('recipient-error').textContent).toContain(COPY[locale]['pay.recipient.contactsDenied']);
    cleanup();
    mount(locale, 'home', { camera: CAMERA });
    await act(async () => undefined);
    await tap('pay-scan');
    expect(screen.getByTestId('pay-error').textContent).toContain(COPY[locale]['pay.recipient.cameraDenied']);
  });

  it('with both flags off neither screen shows a button, whatever the device offers', async () => {
    for (const view of ['home', 'recipient'] as const) {
      mount(locale, view, { camera: CAMERA, contacts: CONTACTS }, { 'p2p.scanCode': false, 'p2p.contactPick': false });
      await act(async () => undefined);
      for (const id of ['pay-scan', 'recipient-scan', 'recipient-contacts']) expect(screen.queryByTestId(id)).toBeNull();
      cleanup();
    }
  });

  it('the buttons are named for a screen reader', async () => {
    mount(locale, 'recipient', { camera: CAMERA, contacts: CONTACTS });
    await act(async () => undefined);
    expect(screen.getByRole('button', { name: COPY[locale]['pay.recipient.scan'] })).toBe(screen.getByTestId('recipient-scan'));
    expect(screen.getByRole('button', { name: COPY[locale]['pay.recipient.contacts'] })).toBe(screen.getByTestId('recipient-contacts'));
  });

  it.each([
    ['the camera', 'recipient', 'recipient-scan', { camera: scanning({ status: 'denied' }) }],
    ['contacts', 'recipient', 'recipient-contacts', { contacts: picking({ status: 'denied' }) }],
    ['the camera, from pay home', 'home', 'pay-scan', { camera: scanning({ status: 'denied' }) }],
  ] as const)('access off for %s has a button that opens the settings', async (_n, view, button, offered) => {
    const opener = recordingOpener();
    mount(locale, view, offered, ON, opener);
    await act(async () => undefined);
    await tap(button);
    expect(opener.settingsOpened).toBe(0);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: COPY[locale]['pay.recipient.openSettings'] })));
    expect(opener.settingsOpened).toBe(1);
    expect(opener.opened).toEqual([]);
  });

  it.each([
    ['no camera', 'recipient-scan', { camera: scanning({ status: 'unavailable' }) }, 'pay.recipient.cameraUnavailable'],
    ['no picker', 'recipient-contacts', { contacts: picking({ status: 'unavailable' }) }, 'pay.recipient.contactsUnavailable'],
    ['a number with no country code', 'recipient-contacts', { contacts: picking({ status: 'granted', contact: { name: 'Bob', phone: '*100' } }) }, 'pay.recipient.needsCountryCode'],
    ['a code that is not a pay code', 'recipient-scan', { camera: scanning({ status: 'granted', payload: 'https://phish.example' }) }, 'pay.recipient.badCode'],
  ] as const)('%s has its own words and no settings button', async (_n, button, offered, key) => {
    mount(locale, 'recipient', offered);
    await act(async () => undefined);
    await tap(button);
    expect(screen.getByTestId('recipient-error').textContent).toContain(COPY[locale][key]);
    expect(screen.queryByRole('button', { name: COPY[locale]['pay.recipient.openSettings'] })).toBeNull();
  });

  it('a picked number is in the field to be read, and Continue is what looks it up', async () => {
    const router = mount(locale, 'recipient', { contacts: picking({ status: 'granted', contact: { name: 'Zeev Contactname', phone: '050-000 0002' } }) });
    await act(async () => undefined);
    await tap('recipient-contacts');
    expect((screen.getByTestId('recipient-input') as HTMLInputElement).value).toBe('+972500000002');
    expect(document.body.textContent).not.toContain('Zeev');
    expect(router.current()).toBe('/pay');
    await tap('recipient-continue');
    expect(router.current()).toBe(`/pay/amount?to=${BOB}&amount=&currency=ILS`);
  });

  it.each([
    ['home', 'pay-scan'],
    ['recipient', 'recipient-scan'],
  ] as const)('a code read after the member left the %s screen opens nothing', async (view, button) => {
    let answer!: (r: ScanResult) => void;
    const router = mount(locale, view, { camera: { scanOnce: () => new Promise<ScanResult>((r) => (answer = r)) } });
    await act(async () => undefined);
    await tap(button);
    cleanup();
    await act(async () => answer({ status: 'granted', payload: `zuz://pay?to=${BOB}` }));
    expect(router.current()).toBe('/pay');
  });
});

describe.each(['en', 'he'] as const)('pay home in the new look (%s, T-1952, TST-UX-001)', (locale) => {
  it('gives each row an icon tile', async () => {
    mount(locale, 'home', { camera: CAMERA });
    await act(async () => undefined);
    // The tile's icon and the chevron.
    for (const id of ['pay-request', 'pay-split', 'pay-scan', 'pay-qr', 'pay-inbox']) expect(screen.getByTestId(id).querySelectorAll('[aria-hidden="true"]'), id).toHaveLength(2);
    // Nothing waits: the row has its name alone.
    expect(screen.getByTestId('pay-inbox').getAttribute('aria-label')).toBe(COPY[locale]['pay.home.inbox']);
  });

  it('says how many requests wait as the row\'s value, which its name then says too', async () => {
    const owed = { id: 'r', requesterPartyId: BOB, payerPartyId: ME, amount: { minor: '700', currency: 'ILS' }, status: 'open', createdAt: '2026-11-10T09:00:00Z', expiresAt: '2026-11-24T09:00:00Z' };
    mount(locale, 'home', {}, ON, recordingOpener(), [owed as never]);
    await act(async () => undefined);
    const waiting = COPY[locale]['pay.home.inboxOwed'].replace('{n}', '1');
    expect(screen.getByTestId('pay-inbox').getAttribute('aria-label')).toBe(`${COPY[locale]['pay.home.inbox']}. ${waiting}`);
    expect(screen.getByText(waiting)).toBeTruthy();
  });

  it('a request whose payment is on its way is not counted as waiting (T-2101)', async () => {
    const onItsWay = { id: 'r', requesterPartyId: BOB, payerPartyId: ME, amount: { minor: '700', currency: 'ILS' }, status: 'open', transferId: 't', createdAt: '2026-11-10T09:00:00Z', expiresAt: '2026-11-24T09:00:00Z' };
    mount(locale, 'home', {}, ON, recordingOpener(), [onItsWay as never]);
    await act(async () => undefined);
    expect(screen.getByTestId('pay-inbox').getAttribute('aria-label')).toBe(COPY[locale]['pay.home.inbox']);
  });
});
