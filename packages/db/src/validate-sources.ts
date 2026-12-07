// Validates data/sources/*.yaml and checks data/sources/schema.json is up to date.
// Runs as part of `pnpm --filter @unbiased/db lint`, so CI fails on an invalid list.
//   node src/validate-sources.ts                 validate
//   node src/validate-sources.ts --write-schema  regenerate schema.json
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { isMain } from './is-main.ts';
import {
  loadSourceLists,
  SourceListError,
  sourceListJsonSchema,
  sourcesDir,
} from './source-list.ts';

export const schemaPath = join(sourcesDir, 'schema.json');

export function renderJsonSchema(): string {
  return `${JSON.stringify(sourceListJsonSchema(), null, 2)}\n`;
}

/** Returns problems found; empty when everything is valid. */
export function validateSources(dir: string = sourcesDir): string[] {
  const problems: string[] = [];
  try {
    loadSourceLists(dir);
  } catch (err) {
    if (err instanceof SourceListError) problems.push(...err.problems);
    else throw err;
  }
  return problems;
}

if (isMain(import.meta.url)) {
  if (process.argv.includes('--write-schema')) {
    writeFileSync(schemaPath, renderJsonSchema());
    process.stdout.write(`wrote ${schemaPath}\n`);
  } else {
    const problems = validateSources();
    if (!isDeepStrictEqual(JSON.parse(readFileSync(schemaPath, 'utf8')), sourceListJsonSchema())) {
      problems.push(
        'data/sources/schema.json is out of date: run `pnpm --filter @unbiased/db sources:schema`',
      );
    }
    if (problems.length) {
      process.stderr.write(`Invalid source lists:\n${problems.map((p) => `  ${p}`).join('\n')}\n`);
      process.exit(1);
    }
    process.stdout.write('source lists are valid\n');
  }
}
