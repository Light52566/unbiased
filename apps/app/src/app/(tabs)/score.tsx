import { PlaceholderScreen } from '@/components/PlaceholderScreen';
import { strings } from '@/i18n';

export default function ScoreScreen() {
  const t = strings();
  return <PlaceholderScreen title={t.tabs.score} message={t.placeholder.score} />;
}
