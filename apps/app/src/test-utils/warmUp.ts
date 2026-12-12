import { act, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';

import { resetDevice } from '@/test-utils/device';

/**
 * Time allowed for the first render of a screen in a test file. That render is slow only once:
 * React Native requires most of its components lazily, so the first render is when jest
 * babel-transforms them, and CI starts every run with an empty transform cache. Measured on the
 * Saved tab (#597): 2.45 s with an empty cache on an idle 4-core machine, 0.16 s with a warm one,
 * and more than 5 s on a CI runner that also runs the other packages' tests at the same time.
 * Only `warmUpRender` uses it; tests keep jest's default 5 s, so a slow or missing sync still fails.
 */
export const COLD_RENDER_TIMEOUT_MS = 30_000;

/**
 * Render `ui` once before the file's tests and throw it away, so the cold-start transform cost
 * above is paid here and not inside the first test's timeout. The device is reset afterwards,
 * so the warm-up leaves no lists, prefs or session behind.
 */
export function warmUpRender(ui: ReactElement) {
  beforeAll(async () => {
    await act(async () => render(ui));
    screen.unmount();
    resetDevice();
  }, COLD_RENDER_TIMEOUT_MS);
}
