import { PlaceholderScreen } from '@/components/PlaceholderScreen';
import { strings } from '@/i18n';

export default function EventsScreen() {
  const t = strings();
  return <PlaceholderScreen title={t.tabs.events} message={t.placeholder.events} />;
}
