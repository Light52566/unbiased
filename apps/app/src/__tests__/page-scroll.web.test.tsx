import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Text } from 'react-native';

import { PageFlatList, PageScrollView } from '@/components/PageScroll';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('page scroll view on web', () => {
  let container: HTMLElement;
  let root: Root;
  const render = (element: ReactElement) => act(async () => root.render(element));

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('reports the position of the page as its own', async () => {
    const onScroll = jest.fn();
    await render(<PageScrollView onScroll={onScroll} />);
    window.scrollTo(0, 120);
    expect(onScroll).toHaveBeenLastCalledWith(
      expect.objectContaining({
        nativeEvent: expect.objectContaining({ contentOffset: { x: 0, y: 120 } }),
      }),
    );
  });

  it('keeps its place and stays quiet while another screen is in front', async () => {
    const onScroll = jest.fn();
    const screens = (front: 'haberler' | 'olaylar') => (
      <>
        <div inert={front !== 'haberler'}>
          <PageScrollView onScroll={onScroll} />
        </div>
        <div inert={front !== 'olaylar'}>
          <PageScrollView />
        </div>
      </>
    );
    await render(screens('haberler'));
    window.scrollTo(0, 700);
    onScroll.mockClear();

    await render(screens('olaylar'));
    expect(window.scrollY).toBe(0);
    window.scrollTo(0, 40);
    expect(onScroll).not.toHaveBeenCalled();

    await render(screens('haberler'));
    expect(window.scrollY).toBe(700);
    await render(screens('olaylar'));
    expect(window.scrollY).toBe(40);
  });

  it('draws a list and passes its ref on', async () => {
    const ref = jest.fn();
    await render(
      <PageFlatList
        ref={ref}
        data={['Birinci', 'İkinci']}
        keyExtractor={(item) => item}
        renderItem={({ item }) => <Text>{item}</Text>}
      />,
    );
    expect(container.textContent).toBe('Birinciİkinci');
    expect(ref).toHaveBeenCalledWith(
      expect.objectContaining({ scrollToOffset: expect.any(Function) }),
    );
  });
});
