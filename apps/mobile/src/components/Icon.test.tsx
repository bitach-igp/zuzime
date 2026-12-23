// @vitest-environment jsdom
// T-1939 (REQ-UX-001): the icon is a tinted image that is always decorative; in Hebrew only the ones that point along the reading direction mirror.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { mobileDark, mobileLight } from '@zuz/tokens';
import { LocaleProvider, type Locale } from '../i18n.ts';
import { Icon } from './Icon.tsx';
import { ICONS, type IconName } from './icons.generated.ts';

afterEach(cleanup);

const MIRRORED: readonly IconName[] = ['arrow-down-left', 'arrow-up-right', 'chevron-left', 'chevron-right', 'tab-pay', 'tab-pay-active'];
const NAMES = Object.keys(ICONS) as IconName[];

const draw = (name: IconName, locale: Locale = 'en', color: string = mobileLight.color.action.primary, size: number = mobileLight.icon.size.lg) =>
  render(
    <LocaleProvider value={locale}>
      <Icon name={name} size={size} color={color} testID="icon" />
    </LocaleProvider>,
  );

describe('Icon', () => {
  it('is hidden from screen readers and has no name of its own', () => {
    draw('bell');
    const icon = screen.getByTestId('icon');
    expect(icon.closest('[aria-hidden="true"]')).toBe(icon);
    expect(icon.getAttribute('aria-label')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('draws the file of its name', () => {
    draw('coffee');
    expect(screen.getByTestId('icon').querySelector('img')?.getAttribute('src')).toMatch(/icons\/coffee\.png$/);
  });

  it('takes the tint it is given, in either mode', () => {
    for (const color of [mobileLight.color.action.primary, mobileDark.color.action.primary]) {
      draw('plus', 'en', color);
      const icon = screen.getByTestId('icon');
      expect(icon.querySelector('feFlood')?.getAttribute('flood-color')).toBe(color);
      // The colour reaches the picture through that filter: the layer that shows the file uses it.
      const layer = icon.querySelector<HTMLElement>('div[style*="background-image"]')!;
      expect(layer.style.filter).toContain(`#${icon.querySelector('filter')!.id}`);
      cleanup();
    }
  });

  it('is as wide and as high as the size it is given', () => {
    draw('plus', 'en', mobileLight.color.text.primary, mobileLight.icon.size.md);
    const style = getComputedStyle(screen.getByTestId('icon'));
    expect([style.width, style.height]).toEqual(['20px', '20px']);
  });

  it('mirrors, in Hebrew, the icons that point along the reading direction and no other', () => {
    const mirrored = (locale: Locale) =>
      NAMES.filter((name) => {
        draw(name, locale);
        const flipped = getComputedStyle(screen.getByTestId('icon')).transform.includes('scaleX(-1)');
        cleanup();
        return flipped;
      }).sort();
    expect(mirrored('he')).toEqual([...MIRRORED].sort());
    expect(mirrored('en')).toEqual([]);
  });
});
