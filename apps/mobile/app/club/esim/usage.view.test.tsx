// @vitest-environment jsdom
// T-1964: the usage screen shows a skeleton only while it reads; a failed read has Try again and a way to the club.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClubApi, EsimUsageApi } from '../../../src/api.ts';
import { fakeDevice } from '../../../src/device.ts';
import { LocaleProvider, t } from '../../../src/i18n.ts';
import { recordingOpener } from '../../../src/linking.ts';
import { memoryRouter, RouterProvider } from '../../../src/navigation.ts';
import { createEsimModel } from '../esim.model.ts';
import { EsimUsageView } from './usage.tsx';

afterEach(cleanup);

async function open(getUsage: EsimUsageApi['getUsage']) {
  const router = memoryRouter('/club/esim/usage');
  const model = createEsimModel({ club: {} as ClubApi, esim: { getUsage }, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date('2026-11-01T09:00:00Z'), newKey: () => 'key-1' });
  render(
    <LocaleProvider value="en">
      <RouterProvider value={router}>
        <EsimUsageView model={model} iccid="899" />
      </RouterProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { router };
}
const usage = { iccid: '899', usedMb: 100, totalMb: 1024, expiresAt: '2026-11-20T00:00:00Z' };

describe('M28 usage that cannot be read (T-1964)', () => {
  it('while reading: a skeleton and no way-out button yet', async () => {
    await open(() => new Promise(() => undefined));
    expect(screen.getByTestId('skeleton')).toBeTruthy();
    expect(screen.queryByTestId('usage-back')).toBeNull();
  });

  it('a failed read ends the skeleton, and Try again shows the meter', async () => {
    let reads = 0;
    await open(async () => {
      if (++reads === 1) throw new Error('down');
      return usage;
    });
    expect(screen.queryByTestId('skeleton')).toBeNull();
    expect(document.body.textContent).toContain(t('common.error.generic', 'en'));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: t('common.retry', 'en') })));
    expect(screen.getByTestId('usage-meter')).toBeTruthy();
    expect(screen.queryByTestId('usage-back')).toBeNull();
  });

  it('a failed read has a way to the club', async () => {
    const { router } = await open(async () => Promise.reject(new Error('down')));
    await act(async () => void fireEvent.click(screen.getByTestId('usage-back')));
    expect(router.current()).toBe('/club');
  });
});
