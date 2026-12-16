import { AxisPicker } from '@unbiased/ui';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { documentTitle } from '@/a11y/documentTitle';
import { RegionPicker } from '@/components/RegionPicker';
import { SaveButton } from '@/components/SaveButton';
import { i18n } from '@/i18n';
import { createList, toggleSaved } from '@/lists/model';
import { loadLists, updateLists } from '@/lists/useLists';
import { themes } from '@/theme/tokens';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

// Tell React this test drives updates through act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const article = {
  id: '11111111-1111-4111-8111-111111111111',
  url: 'https://example.com.tr/haber',
  title: 'Seçim sonuçları açıklandı',
  language: 'tr',
  country: 'TR',
  publishedAt: '2026-12-01T09:00:00+03:00',
  sourceName: 'Örnek Gazete',
};

const roots: Root[] = [];

async function renderDom(element: ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(element));
  // Let stored lists and source choices load.
  await act(async () => {});
  return container;
}

/** Every checkbox and radio in the DOM, with its aria-checked value. */
function toggles(container: HTMLElement): { role: string | null; checked: string | null }[] {
  return [...container.querySelectorAll('[role="checkbox"], [role="radio"]')].map((el) => ({
    role: el.getAttribute('role'),
    checked: el.getAttribute('aria-checked'),
  }));
}

// axe's aria-required-attr: role=checkbox and role=radio need aria-checked, including
// when unchecked. React Native Web drops accessibilityState, so the DOM is what counts.
describe('toggles on web carry aria-checked', () => {
  afterEach(async () => {
    // Unmount first: a later test's list edits would re-render a root whose DOM is gone.
    await act(async () => roots.splice(0).forEach((root) => root.unmount()));
    document.body.innerHTML = '';
  });

  it('the save toggle on a feed card', async () => {
    const container = await renderDom(<SaveButton article={article} />);
    expect(toggles(container)).toEqual([{ role: 'checkbox', checked: 'false' }]);
  });

  it('the list picker a feed card opens when there are several lists', async () => {
    await act(async () => {
      await loadLists();
      updateLists((s) => toggleSaved(createList(s, 'Seçimler', 'local-1'), 'local-1', article));
    });
    const container = await renderDom(<SaveButton article={article} />);
    const opener = container.querySelector<HTMLElement>('[aria-haspopup="dialog"]');
    expect(opener?.textContent).toBe(i18n.t('lists.inList', { name: 'Seçimler' }));
    await act(async () => opener?.click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(toggles(document.body)).toEqual([
      { role: 'checkbox', checked: 'false' },
      { role: 'checkbox', checked: 'true' },
    ]);
  });

  it('the list picker keeps keyboard focus inside and hands it back on close', async () => {
    await act(async () => {
      await loadLists();
      updateLists((s) => createList(s, 'Seçimler', 'local-1'));
    });
    const container = await renderDom(
      <>
        <button type="button">Sayfadaki düğme</button>
        <SaveButton article={article} />
      </>,
    );
    const opener = container.querySelector<HTMLElement>('[aria-haspopup="dialog"]');
    await act(async () => opener?.focus());
    await act(async () => opener?.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    const tab = (shiftKey = false) =>
      act(async () => {
        const event = new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey,
          bubbles: true,
          cancelable: true,
        });
        // A browser moves focus on Tab unless the handler prevents it; jsdom never does.
        (document.activeElement ?? document.body).dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      });

    // Opening focuses the first list's checkbox.
    const first = dialog?.querySelector<HTMLElement>('[role="checkbox"]');
    expect(document.activeElement).toBe(first);

    // Shift+Tab from the first control wraps to the last (Done), Tab wraps back.
    await tab(true);
    expect(document.activeElement?.textContent).toBe(i18n.t('lists.done'));
    expect(dialog?.contains(document.activeElement)).toBe(true);
    await tab();
    expect(document.activeElement).toBe(first);

    // Focus that got outside (a click on the backdrop, say) comes back on the next Tab.
    await act(async () => container.querySelector('button')?.focus());
    await tab();
    expect(dialog?.contains(document.activeElement)).toBe(true);

    // Done closes the picker and returns focus to the button that opened it.
    const done = [...(dialog?.querySelectorAll<HTMLElement>('[role="button"]') ?? [])].find(
      (el) => el.textContent === i18n.t('lists.done'),
    );
    await act(async () => done?.click());
    expect(document.activeElement).toBe(opener);
  });

  it('the region radios, checked and unchecked', async () => {
    const container = await renderDom(<RegionPicker />);
    const found = toggles(container);
    expect(found.length).toBeGreaterThan(1);
    expect(found.every((t) => t.role === 'radio')).toBe(true);
    expect(found.filter((t) => t.checked === 'true')).toHaveLength(1);
    expect(found.filter((t) => t.checked === 'false')).toHaveLength(found.length - 1);
  });

  it('the shared AxisPicker checkboxes', async () => {
    const name = { en: 'Economic', tr: 'Ekonomik' };
    const description = { en: 'Left / right', tr: 'Sol / sağ' };
    const container = await renderDom(
      <AxisPicker
        axes={[
          { id: 'economic', name, description },
          { id: 'social', name, description },
        ]}
        selected={['economic']}
        onChange={() => {}}
        locale="tr"
        colors={themes.light.colors}
      />,
    );
    expect(toggles(container)).toEqual([
      { role: 'checkbox', checked: 'true' },
      { role: 'checkbox', checked: 'false' },
    ]);
  });
});

describe('document title', () => {
  it('names the screen and the app', () => {
    expect(documentTitle('Akış')).toBe('Akış · Unbiased');
  });

  it('is never empty', () => {
    expect(documentTitle(undefined)).toBe('Unbiased');
    expect(documentTitle('  ')).toBe('Unbiased');
  });
});
