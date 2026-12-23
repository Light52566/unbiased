/**
 * The scroll view or list that fills a screen. In the apps these are the plain React Native
 * ones; in a browser (`PageScroll.web.tsx`) the web page itself scrolls instead. Use the
 * plain ones for anything that scrolls inside a part of the screen, such as a dialog.
 */
export {
  FlatList as PageFlatList,
  ScrollView as PageScrollView,
  SectionList as PageSectionList,
} from 'react-native';
