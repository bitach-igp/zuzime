// @vitest-environment jsdom
// T-1753 (REQ-PAY-001): the scan and contacts buttons on pay home and the recipient screen follow what the
// device offers, in English and Hebrew; typing a phone number or a member id works either way.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PayApi } from '../../src/api.ts';
import type { Camera, Contacts } from '../../src/device.ts';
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

type Offered = { camera?: Camera; contacts?: Contacts };
const DEVICES: [string, Offered][] = [
  ['neither', {}],
  ['a camera only', { camera: CAMERA }],
  ['contacts only', { contacts: CONTACTS }],
  ['both', { camera: CAMERA, contacts: CONTACTS }],
];

function mount(locale: Locale, view: 'home' | 'recipient', offered: Offered) {
  const unused = async () => {
    throw new Error('not used');
  };
  const api: PayApi = {
    lastRecipientContext: unused,
    organizations: unused,
    listAccounts: async () => ({ items: [] }),
    listRequests: async () => ({ items: [] }),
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
  const model = createPayModel({ pay: api, router, newKey: () => 'k', now: () => new Date(), me: ME, locale, ...offered });
  render(
    <RouterProvider value={router}>
      <LocaleProvider value={locale}>{view === 'home' ? <PayHomeView model={model} me={ME} /> : <RecipientView model={model} />}</LocaleProvider>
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
});
