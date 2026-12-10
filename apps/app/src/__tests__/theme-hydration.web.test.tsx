import { act } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { Appearance, View } from 'react-native';

import { useTheme } from '@/theme/useTheme';

function Probe() {
  const { scheme, colors } = useTheme();
  return <View testID={scheme} style={{ backgroundColor: colors.background }} />;
}

// Tell React this test drives updates through act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DARK_BACKGROUND = 'rgb(14, 17, 22)';

function probe(container: HTMLElement): HTMLElement {
  return container.firstElementChild as HTMLElement;
}

describe('useTheme on web', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('turns server-rendered markup dark after hydration when the browser prefers dark', async () => {
    const scheme = jest.spyOn(Appearance, 'getColorScheme');
    // The server cannot see the reader's setting.
    scheme.mockReturnValue('light');
    const container = document.createElement('div');
    container.innerHTML = renderToString(<Probe />);
    document.body.appendChild(container);
    expect(probe(container).dataset.testid).toBe('light');

    scheme.mockReturnValue('dark');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      hydrateRoot(container, <Probe />);
    });

    expect(probe(container).dataset.testid).toBe('dark');
    expect(getComputedStyle(probe(container)).backgroundColor).toBe(DARK_BACKGROUND);
  });

  it('follows a change of the browser setting', async () => {
    const listeners: (() => void)[] = [];
    const scheme = jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('light');
    jest.spyOn(Appearance, 'addChangeListener').mockImplementation((listener) => {
      listeners.push(() => listener({ colorScheme: Appearance.getColorScheme() }));
      return { remove: jest.fn() };
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    expect(probe(container).dataset.testid).toBe('light');

    scheme.mockReturnValue('dark');
    await act(async () => listeners.forEach((notify) => notify()));
    expect(probe(container).dataset.testid).toBe('dark');
    await act(async () => root.unmount());
  });
});
