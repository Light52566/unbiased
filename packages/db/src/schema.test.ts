import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { AXIS_IDS } from '@unbiased/shared';
import { getTableConfig } from 'drizzle-orm/pg-core';

import { migrationsFolder } from './migrate.ts';
import { articleScores, articles, EMBEDDING_DIMENSIONS, sources } from './schema.ts';
import { axisSeed } from './seed.ts';

describe('article_scores', () => {
  it('has a primary key that includes scorer_version, so scores are never overwritten', () => {
    const { primaryKeys } = getTableConfig(articleScores);
    assert.equal(primaryKeys.length, 1);
    const columns = primaryKeys[0]!.columns.map((c) => c.name);
    assert.deepEqual(columns, ['article_id', 'axis_id', 'scorer_version']);
  });
});

describe('articles', () => {
  it('stores language, country and a 1024-dimension embedding', () => {
    const { columns } = getTableConfig(articles);
    const byName = new Map(columns.map((c) => [c.name, c]));
    assert.ok(byName.get('language')?.notNull);
    assert.ok(byName.get('country')?.notNull);
    assert.equal(byName.get('embedding')?.getSQLType(), `vector(${EMBEDDING_DIMENSIONS})`);
    assert.equal(EMBEDDING_DIMENSIONS, 1024);
  });

  it('has an HNSW cosine index on embedding', () => {
    const { indexes } = getTableConfig(articles);
    const hnsw = indexes.find((i) => i.config.method === 'hnsw');
    assert.ok(hnsw, 'expected an hnsw index');
    assert.equal(hnsw.config.name, 'articles_embedding_hnsw_idx');
  });
});

describe('sources', () => {
  it('stores country, language, ownership and is_curated', () => {
    const names = getTableConfig(sources).columns.map((c) => c.name);
    for (const name of ['country', 'language', 'ownership', 'is_curated']) {
      assert.ok(names.includes(name), `missing column ${name}`);
    }
  });
});

describe('migrations', () => {
  it('create the vector extension before anything uses it', () => {
    const files = readdirSync(migrationsFolder)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    const first = readFileSync(join(migrationsFolder, files[0]!), 'utf8');
    const ext = first.indexOf('CREATE EXTENSION IF NOT EXISTS vector');
    assert.ok(ext >= 0, 'first migration must create the vector extension');
    assert.ok(ext < first.indexOf('vector(1024)'));
  });
});

describe('axis seed', () => {
  it('covers every shared axis id with English and Turkish labels', () => {
    assert.deepEqual(axisSeed.map((a) => a.id).sort(), [...AXIS_IDS].sort());
    for (const axis of axisSeed) {
      for (const text of [axis.name, axis.description, axis.negativePole, axis.positivePole]) {
        assert.ok(text.en, `${axis.id}: missing en`);
        assert.ok(text.tr, `${axis.id}: missing tr`);
      }
    }
  });
});
