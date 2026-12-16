import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SourceSettingsSchema, UserSettingsInputSchema } from './index.ts';

const sources = {
  version: 2,
  active: 'main',
  lists: [{ id: 'main', name: '  Gündem  ', off: [], on: [] }],
  custom: [],
  region: 'TR',
};

describe('UserSettingsInput', () => {
  it('takes the documents the app stores on the device', () => {
    const input = {
      sources,
      axes: { version: 1, hidden: ['government_alignment', 'an_axis_from_a_newer_app'] },
      savedFeeds: {
        version: 1,
        feeds: [{ id: 'a', name: 'Seçim', filter: { languages: ['tr'] }, sort: 'newest' }],
      },
    };
    const parsed = UserSettingsInputSchema.parse(input);
    assert.equal(parsed.sources?.lists[0]?.name, 'Gündem');
    assert.deepEqual(parsed.axes, input.axes);
    assert.deepEqual(UserSettingsInputSchema.parse({}), {});
  });

  it('takes how feed cards show bias, meters or tags', () => {
    const axes = { version: 1, hidden: [], display: 'tags' };
    assert.deepEqual(UserSettingsInputSchema.parse({ axes }).axes, axes);
    const bad = { ...axes, display: 'stars' };
    assert.equal(UserSettingsInputSchema.safeParse({ axes: bad }).success, false);
  });

  it('rejects unknown kinds, old formats and bad regions', () => {
    assert.equal(UserSettingsInputSchema.safeParse({ theme: 'dark' }).success, false);
    // The first source format (an allow list) is converted on the device before upload.
    const v1 = { selectedIds: null, custom: [] };
    assert.equal(UserSettingsInputSchema.safeParse({ sources: v1 }).success, false);
    assert.equal(SourceSettingsSchema.safeParse({ ...sources, region: 'Türkiye' }).success, false);
  });
});
