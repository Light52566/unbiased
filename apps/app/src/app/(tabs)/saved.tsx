import { PlaceholderScreen } from '@/components/PlaceholderScreen';
import { strings } from '@/i18n';

export default function SavedScreen() {
  const t = strings();
  return <PlaceholderScreen title={t.tabs.saved} message={t.placeholder.saved} />;
}
