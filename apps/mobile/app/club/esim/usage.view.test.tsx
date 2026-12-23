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

async function open(getUsage: EsimUsageApi['getUsage'], locale: 'en' | 'he' = 'en') {
  const router = memoryRouter('/club');
  router.push('/club/esim/usage');
  const model = createEsimModel({ club: {} as ClubApi, esim: { getUsage }, device: fakeDevice(), opener: recordingOpener(), router, now: () => new Date('2026-11-01T09:00:00Z'), newKey: () => 'key-1' });
  const tree = (iccid: string) => (
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <EsimUsageView model={model} iccid={iccid} />
      </RouterProvider>
    </LocaleProvider>
  );
  const view = render(tree('899'));
  await act(async () => undefined);
  return { router, model, show: (iccid: string) => act(async () => view.rerender(tree(iccid))) };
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
    expect(router.history).toEqual(['/club']);
  });
});

/** Reads held until the test answers each, by the order they were asked in. */
function held() {
  const reads: { iccid: string; ok(usedMb?: number): Promise<void>; fail(): Promise<void> }[] = [];
  const getUsage: EsimUsageApi['getUsage'] = (iccid) =>
    new Promise((resolve, reject) => {
      reads.push({ iccid, ok: (usedMb = 100) => act(async () => resolve({ ...usage, iccid, usedMb })), fail: () => act(async () => reject(new Error('down'))) });
    });
  return { reads, getUsage };
}

describe('M28 one usage read after another (T-1950)', () => {
  it('after the number changes, the failure of the earlier read does not cover the newer meter', async () => {
    const api = held();
    const s = await open(api.getUsage);
    await s.show('900');
    await api.reads[1]!.ok();
    await api.reads[0]!.fail();
    expect(screen.getByTestId('usage-meter')).toBeTruthy();
    expect(document.body.textContent).not.toContain(t('common.error.generic', 'en'));
    expect(s.model.store.get()).toMatchObject({ status: 'ready', usage: { iccid: '900' } });
  });

  it('nor does the earlier answer take the newer number\'s place, or end its skeleton', async () => {
    const api = held();
    const s = await open(api.getUsage);
    await s.show('900');
    await api.reads[0]!.ok();
    expect(screen.queryByTestId('usage-meter')).toBeNull();
    expect(screen.getByTestId('skeleton')).toBeTruthy();
    await api.reads[1]!.fail();
    expect(document.body.textContent).toContain(t('common.error.generic', 'en'));
  });

  it('a retry while a read is out: only the newest read counts', async () => {
    const api = held();
    const s = await open(api.getUsage);
    await api.reads[0]!.fail();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: t('common.retry', 'en') })));
    expect(screen.getByTestId('skeleton')).toBeTruthy();
    expect(screen.queryByTestId('usage-back')).toBeNull();
    await act(async () => void s.model.loadUsage('899'));
    await api.reads[2]!.ok(512);
    await api.reads[1]!.fail();
    expect(screen.getByTestId('usage-meter')).toBeTruthy();
    expect(s.model.store.get()).toMatchObject({ status: 'ready' });
  });
});

describe('M28 in Hebrew (T-1950)', () => {
  it('shows the meter, its words and the way to top up', async () => {
    await open(async () => usage, 'he');
    expect(document.body.textContent).toContain(t('usage.title', 'he'));
    expect(screen.getByTestId('usage-top-up').textContent).toBe(t('usage.topUp', 'he'));
    expect(screen.getByRole('progressbar', { name: t('usage.meter', 'he') })).toBeTruthy();
  });

  it('a failed read says so, with both ways on', async () => {
    await open(async () => Promise.reject(new Error('down')), 'he');
    expect(screen.getByRole('button', { name: t('common.retry', 'he') })).toBeTruthy();
    expect(screen.getByTestId('usage-back').textContent).toBe(t('common.back', 'he'));
  });
});
