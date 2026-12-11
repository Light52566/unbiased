import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ArticleAxisScoreSchema,
  ArticleSchema,
  AxisSchema,
  FeedAxisScoreSchema,
  ScoreSchema,
  ScoreSnippetRequestSchema,
  ScoreSnippetResponseSchema,
  SourceSchema,
} from './index.ts';

const SOURCE_ID = '3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f';
const ARTICLE_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

// Turkish fixture: scoring and types must never assume English.
const turkishSource = {
  id: SOURCE_ID,
  name: 'Örnek Gazete',
  url: 'https://ornek-gazete.example.com.tr',
  country: 'TR',
  language: 'tr',
  ownership: 'Örnek Medya Grubu',
  isCurated: true,
};

const turkishArticle = {
  id: ARTICLE_ID,
  sourceId: SOURCE_ID,
  url: 'https://ornek-gazete.example.com.tr/ekonomi/faiz-karari',
  title: 'Merkez Bankası faiz kararını açıkladı',
  summary: null,
  language: 'tr',
  country: 'TR',
  publishedAt: '2026-12-07T09:30:00+03:00',
};

const score = {
  articleId: ARTICLE_ID,
  axis: 'government_alignment',
  value: 0.62,
  confidence: 0.8,
  evidence: [{ start: 0, end: 14, quote: 'Merkez Bankası' }],
  scorerVersion: 'llm-rubric@1.0.0',
  calibrated: false,
};

const without = <T extends object>(obj: T, key: keyof T) => {
  const copy = { ...obj };
  delete copy[key];
  return copy;
};

describe('Source', () => {
  test('parses a Turkish source', () => {
    assert.deepEqual(SourceSchema.parse(turkishSource), turkishSource);
  });

  test('requires country and language', () => {
    assert.equal(SourceSchema.safeParse(without(turkishSource, 'country')).success, false);
    assert.equal(SourceSchema.safeParse(without(turkishSource, 'language')).success, false);
  });
});

describe('Article', () => {
  test('parses a Turkish article', () => {
    assert.deepEqual(ArticleSchema.parse(turkishArticle), turkishArticle);
  });

  test('requires country and language', () => {
    assert.equal(ArticleSchema.safeParse(without(turkishArticle, 'country')).success, false);
    assert.equal(ArticleSchema.safeParse(without(turkishArticle, 'language')).success, false);
  });
});

describe('Score', () => {
  test('parses a score with evidence, version and calibration flag', () => {
    assert.deepEqual(ScoreSchema.parse(score), score);
  });

  test('value must be within -1..1', () => {
    for (const value of [-1, 0, 1]) assert.ok(ScoreSchema.parse({ ...score, value }));
    for (const value of [-1.01, 1.01]) {
      assert.equal(ScoreSchema.safeParse({ ...score, value }).success, false);
    }
  });

  test('confidence must be within 0..1', () => {
    for (const confidence of [-0.1, 1.1]) {
      assert.equal(ScoreSchema.safeParse({ ...score, confidence }).success, false);
    }
  });

  test('requires scorerVersion and calibrated', () => {
    assert.equal(ScoreSchema.safeParse({ ...score, scorerVersion: '' }).success, false);
    assert.equal(ScoreSchema.safeParse(without(score, 'calibrated')).success, false);
  });

  test('evidence spans need end > start', () => {
    const bad = { ...score, evidence: [{ start: 5, end: 5, quote: 'x' }] };
    assert.equal(ScoreSchema.safeParse(bad).success, false);
  });
});

describe('Score snippet', () => {
  test('accepts a Turkish snippet with country and language', () => {
    const req = { text: 'Merkez Bankası faiz kararını açıkladı.', country: 'TR', language: 'tr' };
    assert.deepEqual(ScoreSnippetRequestSchema.parse(req), req);
    assert.ok(ScoreSnippetRequestSchema.parse({ text: 'x' }));
  });

  test('rejects blank, too long and unknown fields', () => {
    for (const body of [{ text: ' ' }, { text: 'a'.repeat(20_001) }, { text: 'x', foo: 1 }]) {
      assert.equal(ScoreSnippetRequestSchema.safeParse(body).success, false);
    }
  });

  test('response bands stay on the axis', () => {
    const axisScore = {
      axis: 'economic',
      score: 0.2,
      confidence: 0.5,
      low: -0.1,
      high: 0.5,
      evidence: [],
      scorerVersion: 'llm-rubric@1.0.0',
      calibrated: false,
    };
    const res = { language: 'tr', country: 'ZZ', words: 5, scores: [axisScore] };
    assert.deepEqual(ScoreSnippetResponseSchema.parse(res), res);
    const off = { ...res, scores: [{ ...axisScore, high: 1.2 }] };
    assert.equal(ScoreSnippetResponseSchema.safeParse(off).success, false);
  });
});

describe('Article axis score', () => {
  const axisScore = {
    axis: 'economic',
    score: 0.25,
    confidence: 0.8,
    low: 0,
    high: 0.5,
    scorerVersion: 'blend@1.0.0+abc',
    calibrated: false,
    disagreement: 0.4,
    evidence: [{ start: 0, end: 14, quote: 'Merkez Bankası' }],
    relative: { event: null, feed: null, outlet: null },
  };

  test('carries the judge disagreement, or null with one judge', () => {
    assert.deepEqual(ArticleAxisScoreSchema.parse(axisScore), axisScore);
    const oneJudge = { ...axisScore, disagreement: null };
    assert.deepEqual(ArticleAxisScoreSchema.parse(oneJudge), oneJudge);
  });

  test('requires disagreement, within 0..2', () => {
    assert.equal(
      ArticleAxisScoreSchema.safeParse(without(axisScore, 'disagreement')).success,
      false,
    );
    for (const disagreement of [-0.1, 2.1]) {
      assert.equal(ArticleAxisScoreSchema.safeParse({ ...axisScore, disagreement }).success, false);
    }
  });

  test('feed scores leave it out', () => {
    assert.equal('disagreement' in FeedAxisScoreSchema.shape, false);
  });
});

describe('Axis', () => {
  test('parses an axis with en and tr labels and requires English', () => {
    const axis = {
      id: 'government_alignment',
      name: { en: 'Government alignment', tr: 'Hükümete yakınlık' },
      description: { en: 'Opposition to government-aligned', tr: 'Muhalif ile hükümete yakın' },
      negativePole: { en: 'Opposition', tr: 'Muhalif' },
      positivePole: { en: 'Government-aligned', tr: 'Hükümete yakın' },
    };
    assert.deepEqual(AxisSchema.parse(axis), axis);
    assert.equal(AxisSchema.safeParse({ ...axis, name: { tr: 'Ekonomi' } }).success, false);
  });
});
