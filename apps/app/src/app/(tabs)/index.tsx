import { PlaceholderScreen } from '@/components/PlaceholderScreen';
import { strings } from '@/i18n';

export default function FeedScreen() {
  const t = strings();
  return <PlaceholderScreen title={t.tabs.feed} message={t.placeholder.feed} />;
}
