import {
  cloneElement,
  type ComponentRef,
  type ReactElement,
  type Ref,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from 'react';
import {
  FlatList,
  type FlatListProps,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
  SectionList,
  type SectionListProps,
  StyleSheet,
  View,
  type ViewProps,
} from 'react-native';

type Props = ScrollViewProps & { ref?: Ref<unknown> };

/** Marks the element for the rules in `pageScrollCss.ts`, which let the page grow with it. */
const pageMarker = { dataSet: { pageScroll: '' } } as ViewProps;

/**
 * A screen's scroll view for the browser. It does not scroll: it is as tall as its content,
 * and the web page scrolls. Only then does Safari collapse its URL bar and scroll to the top
 * on a status bar tap.
 *
 * All open screens share the page's one scroll position, so each remembers its own while
 * another is in front. Screens that are not in front are `inert`.
 */
export function PageScrollView({
  ref,
  style,
  contentContainerStyle,
  children,
  testID,
  refreshControl,
  onScroll,
  onLayout,
  onContentSizeChange,
}: Props) {
  const view = useRef<ComponentRef<typeof View>>(null);
  const element = () => view.current as unknown as HTMLElement;

  /** The sizes a scroll view of its own would have: the window without the bars. */
  const measure = () => {
    const { offsetWidth: width, offsetHeight: height } = element();
    const bars = document.documentElement.scrollHeight - height;
    return { width, height, visibleHeight: Math.max(window.innerHeight - bars, 0) };
  };
  const emitScroll = useEffectEvent((event: Event) => {
    const { width, height, visibleHeight } = measure();
    onScroll?.({
      timeStamp: event.timeStamp,
      nativeEvent: {
        contentOffset: { x: 0, y: window.scrollY },
        contentSize: { width, height },
        layoutMeasurement: { width, height: visibleHeight },
      },
    } as NativeSyntheticEvent<NativeScrollEvent>);
  });
  const emitLayout = useEffectEvent(() => {
    const { width, visibleHeight } = measure();
    onLayout?.({
      nativeEvent: { layout: { x: 0, y: 0, width, height: visibleHeight } },
    } as LayoutChangeEvent);
  });

  useLayoutEffect(() => {
    // The browser would restore a position before the screen it belongs to is back.
    window.history.scrollRestoration = 'manual';
    const inFront = () => !element().closest('[inert]');
    let active = false;
    let position = 0;

    // Runs right after React's update and before the browser paints, so nothing jumps.
    const onFrontChange = () => {
      if (inFront() === active) return;
      active = !active;
      if (!active) return;
      window.scrollTo(0, position);
      emitLayout();
    };
    const handleScroll = (event: Event) => {
      if (!inFront()) return;
      position = window.scrollY;
      emitScroll(event);
    };
    const handleResize = () => {
      if (active) emitLayout();
    };

    onFrontChange();
    const observer = new MutationObserver(onFrontChange);
    observer.observe(document.body, { subtree: true, attributeFilter: ['inert'] });
    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleResize);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  // The parts of ScrollView's ref that lists call.
  useImperativeHandle(ref, () => ({
    getScrollableNode: element,
    scrollTo: ({ y = 0, animated = true }: { y?: number; animated?: boolean }) =>
      window.scrollTo({ top: y, behavior: animated ? 'smooth' : 'auto' }),
  }));

  const page = (
    <View ref={view} testID={testID} style={[style, styles.page]} {...pageMarker}>
      <View
        style={contentContainerStyle}
        onLayout={({ nativeEvent: { layout } }) =>
          onContentSizeChange?.(layout.width, layout.height)
        }
      >
        {children}
      </View>
    </View>
  );
  return refreshControl
    ? cloneElement(refreshControl as ReactElement<{ children?: ReactElement }>, {}, page)
    : page;
}

const renderPage = (props: ScrollViewProps) => <PageScrollView {...props} />;

export function PageFlatList<T>(props: FlatListProps<T> & { ref?: Ref<FlatList<T>> }) {
  return <FlatList {...props} renderScrollComponent={renderPage} />;
}

export function PageSectionList<T>(props: SectionListProps<T>) {
  return <SectionList {...props} renderScrollComponent={renderPage} />;
}

const styles = StyleSheet.create({
  page: { flexGrow: 1, flexShrink: 0, flexBasis: 'auto' },
});
