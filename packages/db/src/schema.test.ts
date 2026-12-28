import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { AXIS_IDS, CATEGORIES, TopicSchema, USAGE_EVENTS } from '@unbiased/shared';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { parse } from 'yaml';

import { migrationsFolder } from './migrate.ts';
import {
  articleScores,
  articles,
  EMBEDDING_DIMENSIONS,
  fetchOutcomes,
  rawItems,
  sourceFetchState,
  sources,
  usageEvents,
} from './schema.ts';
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

  it('records which model produced the embedding', () => {
    const { columns } = getTableConfig(articles);
    const model = columns.find((c) => c.name === 'embedding_model');
    assert.equal(model?.getSQLType(), 'text');
    assert.ok(!model?.notNull);
  });

  it('records failed embed attempts and when the worker gave up', () => {
    const { columns } = getTableConfig(articles);
    const attempts = columns.find((c) => c.name === 'embed_attempts');
    assert.equal(attempts?.getSQLType(), 'integer');
    assert.ok(attempts?.notNull);
    assert.equal(attempts?.default, 0);
    const failedAt = columns.find((c) => c.name === 'embed_failed_at');
    assert.equal(failedAt?.getSQLType(), 'timestamp with time zone');
    assert.ok(!failedAt?.notNull);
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

describe('fetch tables', () => {
  it('give sources a fetch interval limited to 15..60 minutes', () => {
    const { columns, checks } = getTableConfig(sources);
    const interval = columns.find((c) => c.name === 'fetch_interval_minutes');
    assert.ok(interval?.notNull);
    assert.ok(checks.some((c) => c.name === 'sources_fetch_interval_minutes_check'));
  });

  it('keep one raw item per source and guid, with language and country', () => {
    const { columns, indexes } = getTableConfig(rawItems);
    const unique = indexes.find((i) => i.config.name === 'raw_items_source_guid_key');
    assert.ok(unique?.config.unique);
    assert.deepEqual(
      unique.config.columns.map((c) => ('name' in c ? c.name : '')),
      ['source_id', 'guid'],
    );
    const byName = new Map(columns.map((c) => [c.name, c]));
    assert.ok(byName.get('language')?.notNull);
    assert.ok(byName.get('country')?.notNull);
  });

  it('give sources a summary_only flag that defaults to false', () => {
    const column = getTableConfig(sources).columns.find((c) => c.name === 'summary_only');
    assert.ok(column?.notNull);
    assert.equal(column.default, false);
  });

  it('give sources an optional article_path for plain sitemaps (#589)', () => {
    const column = getTableConfig(sources).columns.find((c) => c.name === 'article_path');
    assert.ok(column);
    assert.equal(column.notNull, false);
  });

  it('keep at most one article per content hash, with optional text', () => {
    const { columns, indexes } = getTableConfig(articles);
    const unique = indexes.find((i) => i.config.name === 'articles_content_hash_key');
    assert.ok(unique?.config.unique);
    const byName = new Map(columns.map((c) => [c.name, c]));
    assert.equal(byName.get('text')?.notNull, false);
  });

  it('keep one fetch state row per source', () => {
    const { columns } = getTableConfig(sourceFetchState);
    assert.ok(columns.find((c) => c.name === 'source_id')?.primary);
  });

  it('keep skipped child sitemaps on the fetch state, empty by default', () => {
    const { columns } = getTableConfig(sourceFetchState);
    const skipped = columns.find((c) => c.name === 'skipped_sitemaps');
    assert.equal(skipped?.getSQLType(), 'jsonb');
    assert.equal(skipped?.notNull, true);
    assert.deepEqual(skipped?.default, []);
  });

  it('count fetch outcomes per day, source and status, removed with the source (#741)', () => {
    const { primaryKeys, foreignKeys } = getTableConfig(fetchOutcomes);
    assert.deepEqual(
      primaryKeys[0]?.columns.map((c) => c.name),
      ['day', 'source_id', 'status'],
    );
    assert.equal(foreignKeys[0]?.onDelete, 'cascade');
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

describe('categories', () => {
  it('are the ones the worker finds in data/topics/categories.yaml, labelled in en and tr', () => {
    const file = new URL('../../../data/topics/categories.yaml', import.meta.url);
    const sections = parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(CATEGORIES.map((c) => c.id).sort(), Object.keys(sections).sort());
    for (const category of CATEGORIES) {
      TopicSchema.parse(category);
      assert.ok(category.name.tr, `${category.id}: missing tr`);
    }
  });
});

/** The quoted values in an `x in ('a', 'b')` list, sorted. */
function quotedValues(text: string): string[] {
  const list = /\bin\s*\(([^)]*)\)/i.exec(text)?.[1];
  assert.ok(list, `no in (...) list in: ${text}`);
  return [...list.matchAll(/'([^']*)'/g)].map((m) => m[1]!).sort();
}

describe('usage_events', () => {
  it('allows the same event names in the schema CHECK, the latest migration and USAGE_EVENTS', () => {
    const shared = [...USAGE_EVENTS].sort();

    const check = getTableConfig(usageEvents).checks.find(
      (c) => c.name === 'usage_events_event_check',
    );
    assert.ok(check, 'usage_events_event_check is missing from schema.ts');
    const schemaSql = new PgDialect().sqlToQuery(check.value).sql;
    assert.deepEqual(quotedValues(schemaSql), shared, 'schema.ts CHECK differs from USAGE_EVENTS');

    // The newest migration that (re)defines the constraint is what the database enforces.
    const latest = readdirSync(migrationsFolder)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((f) => readFileSync(join(migrationsFolder, f), 'utf8'))
      .flatMap((text) => [...text.matchAll(/"usage_events_event_check" CHECK \((.*)\)/g)])
      .at(-1);
    assert.ok(latest, 'no migration creates usage_events_event_check');
    assert.deepEqual(quotedValues(latest[1]!), shared, 'migration CHECK differs from USAGE_EVENTS');
  });
});
