import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { parse as parseYaml } from 'yaml';

import { renames, sourceRow } from './seed.ts';
import {
  loadSourceLists,
  normaliseHomepage,
  parseSourceList,
  seedSourcesDir,
  SourceListError,
  sourceListJsonSchema,
  sourcesDir,
} from './source-list.ts';
import { schemaPath, validateSources } from './validate-sources.ts';

const fixtures = (name: string) =>
  fileURLToPath(new URL(`./fixtures/sources/${name}/`, import.meta.url));

describe('source lists', () => {
  it('loads valid lists, including a Turkish one', () => {
    const all = loadSourceLists(fixtures('valid'));
    assert.deepEqual(
      all.map((s) => s.name),
      ['Örnek Gazete', 'Örnek Gazete English', 'Example Daily'],
    );
    const tr = all[0]!;
    assert.equal(tr.language, 'tr');
    assert.equal(tr.prior_ratings[0]?.rater, 'Örnek Medya Gözlemevi');
    assert.equal(tr.prior_ratings[0]?.retrieved, '2026-12-01');
    // prior_ratings defaults to an empty list
    assert.deepEqual(all[2]!.prior_ratings, []);
    // summary_only defaults to false
    assert.deepEqual(
      all.map((s) => s.summary_only),
      [false, true, false],
    );
  });

  it('maps entries to curated sources rows', () => {
    const row = sourceRow(loadSourceLists(fixtures('valid'))[0]!);
    assert.equal(row.url, 'https://ornek-gazete.example.com.tr/');
    assert.equal(row.feedUrl, 'https://ornek-gazete.example.com.tr/rss');
    assert.equal(row.ownership, 'Örnek Medya Grubu');
    assert.equal(row.kind, 'newspaper');
    assert.equal(row.isCurated, true);
    assert.equal(row.summaryOnly, false);
    assert.equal(sourceRow(loadSourceLists(fixtures('valid'))[1]!).summaryOnly, true);
  });

  it('loads and maps a list with no prior ratings at all', () => {
    const all = loadSourceLists(fixtures('no-ratings'));
    assert.equal(all.length, 2);
    for (const entry of all) {
      assert.deepEqual(entry.prior_ratings, []);
      assert.deepEqual(sourceRow(entry).priorRatings, []);
    }
  });

  it('reports every problem with file and path', () => {
    const problems = validateSources(fixtures('invalid'));
    const expected = [
      /^de\.yaml: \.sources\[0\]\.homepage: /,
      /^de\.yaml: \.sources\[0\]\.kind: /,
      /^de\.yaml: \.sources\[0\]\.language: Expected a BCP 47 language tag/,
      /^de\.yaml: \.sources\[1\]\.prior_ratings\[0\]\.retrieved: /,
    ];
    for (const re of expected) {
      assert.ok(
        problems.some((p) => re.test(p)),
        `no problem matching ${re}:\n${problems.join('\n')}`,
      );
    }
    assert.throws(() => loadSourceLists(fixtures('invalid')), SourceListError);
  });

  it('rejects a country that does not match the file name', () => {
    const text = readFileSync(new URL('./fixtures/sources/valid/us.yaml', import.meta.url), 'utf8');
    const { problems } = parseSourceList('ca.yaml', text);
    assert.deepEqual(problems, [
      'ca.yaml: .sources[0].country: "US" does not match file name (expected "CA")',
    ]);
  });

  it('rejects broken YAML, unknown keys and missing fields', () => {
    assert.match(
      parseSourceList('us.yaml', 'sources: [').problems[0]!,
      /^us\.yaml: not valid YAML: /,
    );
    const entry = {
      name: 'X',
      homepage: 'https://x.example.com/',
      feed_url: null,
      kind: 'digital',
      country: 'US',
      language: 'en',
      owner: null,
    };
    const unknown = JSON.stringify({ sources: [{ ...entry, bias: 'left' }] });
    assert.match(parseSourceList('us.yaml', unknown).problems[0]!, /^us\.yaml: \.sources\[0\]: /);
    const { language: _drop, ...missing } = entry;
    assert.match(
      parseSourceList('us.yaml', JSON.stringify({ sources: [missing] })).problems[0]!,
      /^us\.yaml: \.sources\[0\]\.language: /,
    );
  });

  it('rejects the same homepage listed twice', () => {
    const problems = validateSources(fixtures('duplicate'));
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /us\.yaml: \.sources\[1\]\.homepage: duplicate of us\.yaml/);
  });

  it('rejects the same feed URL listed twice, but allows any number of null feeds', () => {
    assert.deepEqual(validateSources(fixtures('duplicate-feed')), [
      'tr.yaml: .sources[1].feed_url: duplicate of tr.yaml: .sources[0] (https://ornek-gazete.example.com.tr/rss)',
    ]);
  });

  it('normalises homepage host case, default port and trailing slash', () => {
    for (const spelling of [
      'https://example.com',
      'https://example.com/',
      'https://EXAMPLE.com',
      'https://example.com:443/',
      'https://example.com//',
    ]) {
      assert.equal(normaliseHomepage(spelling), 'https://example.com/', spelling);
    }
    assert.equal(normaliseHomepage('http://Example.com:80/en/'), 'http://example.com/en');
    assert.equal(normaliseHomepage('https://www.aa.com.tr/tr'), 'https://www.aa.com.tr/tr');
    // Non-default ports and path case are kept.
    assert.equal(normaliseHomepage('https://example.com:8443/EN'), 'https://example.com:8443/EN');
    // Internationalised hosts match whatever their case.
    assert.equal(
      normaliseHomepage('https://ÖRNEK.example'),
      normaliseHomepage('https://örnek.example/'),
    );
  });

  it('rejects the same homepage spelled differently, within and across files', () => {
    assert.deepEqual(validateSources(fixtures('respelled')), [
      'tr.yaml: .sources[1].homepage: duplicate of tr.yaml: .sources[0] (https://ÖRNEK.example)',
      'us.yaml: .sources[0].homepage: duplicate of tr.yaml: .sources[2] (https://Ornek-Gazete.Example.com.tr:443)',
      'us.yaml: .sources[2].homepage: duplicate of us.yaml: .sources[1] (https://daily.example.com/news/)',
    ]);
  });

  it('uses the normalised homepage as the sources row url', () => {
    const [entry] = loadSourceLists(fixtures('valid'));
    assert.equal(
      sourceRow({ ...entry!, homepage: 'https://ORNEK-gazete.example.com.tr' }).url,
      sourceRow(entry!).url,
    );
    assert.equal(sourceRow(entry!).url, 'https://ornek-gazete.example.com.tr/');
  });

  it('accepts previous homepages and pairs them, normalised, with the new homepage', () => {
    const entries = loadSourceLists(fixtures('renamed'));
    assert.deepEqual(entries[0]!.previous_homepages, ['https://Eski-Gazete.example.com.tr:443']);
    // Defaults to an empty list.
    assert.deepEqual(entries[1]!.previous_homepages, []);
    assert.deepEqual(renames(entries), [
      {
        from: 'https://eski-gazete.example.com.tr/',
        to: 'https://yeni-gazete.example.com.tr/',
      },
    ]);
  });

  it('rejects a previous homepage that is a current homepage or listed twice', () => {
    assert.deepEqual(validateSources(fixtures('renamed-invalid')), [
      'tr.yaml: .sources[0].previous_homepages[0]: is the current homepage of tr.yaml: .sources[1] (https://ORNEK-haber.example.com.tr)',
      'tr.yaml: .sources[1].previous_homepages[0]: duplicate of tr.yaml: .sources[0].previous_homepages[1] (https://eski.example.com.tr/)',
    ]);
  });
});

describe('data/sources', () => {
  it('every checked-in list is valid', () => {
    assert.deepEqual(validateSources(sourcesDir), []);
  });

  it('lists Euractiv under its new name, Rapporteur, owned by Mediahuis (#289)', () => {
    const all = loadSourceLists(sourcesDir);
    const hosts = all.map((s) => new URL(normaliseHomepage(s.homepage)).host);
    assert.ok(!hosts.includes('www.euractiv.com'), 'euractiv.com is no longer a separate outlet');
    const rapporteur = all.find((s) => s.name === 'Rapporteur');
    assert.ok(rapporteur, 'be.yaml lists Rapporteur');
    assert.equal(rapporteur.homepage, 'https://www.rapporteur.com/');
    assert.equal(rapporteur.feed_url, 'https://www.rapporteur.com/feed/');
    assert.equal(rapporteur.owner, 'Mediahuis');
    assert.equal(rapporteur.country, 'BE');
    assert.equal(rapporteur.language, 'en');
  });

  it('seeds the old Euractiv row into Rapporteur (#298)', () => {
    assert.deepEqual(
      renames(loadSourceLists(sourcesDir)).filter((r) => r.from.includes('euractiv')),
      [{ from: 'https://www.euractiv.com/', to: 'https://www.rapporteur.com/' }],
    );
  });

  // #245 set these to null because their old feeds were dead or not feeds. #260 found a
  // working feed for Le Point and Rapporteur; The Brussels Times and il Giornale have none.
  it('lists the feeds #260 found for sources #245 dropped', () => {
    const byName = new Map(loadSourceLists(sourcesDir).map((s) => [s.name, s]));
    assert.equal(byName.get('The Brussels Times')?.feed_url, null);
    assert.equal(byName.get('il Giornale')?.feed_url, null);
    const expected: Record<string, string> = {
      'Le Point': 'https://www.lepoint.fr/arc/outboundfeeds/sitemap-news.xml',
      // Euractiv's feed redirected to rapporteur.com; #289 relisted it as Rapporteur.
      Rapporteur: 'https://www.rapporteur.com/feed/',
    };
    for (const [name, feed] of Object.entries(expected)) {
      assert.equal(byName.get(name)?.feed_url, feed, name);
    }
  });

  it('turns off the Polish feeds that refuse the beta PC too (#325)', () => {
    const byName = new Map(loadSourceLists(sourcesDir).map((s) => [s.name, s]));
    assert.equal(byName.get('wPolityce')?.feed_url, null);
    assert.equal(byName.get('Do Rzeczy')?.feed_url, null);
  });

  it('turns off AP and Reuters, whose sitemaps refuse the beta PC (#271)', () => {
    const byName = new Map(loadSourceLists(sourcesDir).map((s) => [s.name, s]));
    for (const name of ['Associated Press', 'Reuters']) {
      assert.equal(byName.get(name)?.feed_url, null, name);
      assert.equal(byName.get(name)?.summary_only, true, name);
    }
  });

  it('adds ANKA Haber Ajansı through its plain sitemap, /haber/ pages only (#589)', () => {
    const anka = loadSourceLists(sourcesDir).find((s) => s.name === 'ANKA Haber Ajansı');
    assert.ok(anka);
    assert.equal(anka.feed_url, 'https://ankahaber.net/sitemap/1.xml');
    assert.equal(anka.article_path, '/haber/');
    assert.equal(anka.kind, 'news_agency');
    assert.equal(anka.language, 'tr');
    assert.equal(sourceRow(anka).articlePath, '/haber/');
  });

  it('article_path defaults to null and must be a path (#589)', () => {
    const entry = (extra: string) =>
      [
        'sources:',
        '  - name: Örnek Ajans',
        '    homepage: https://ajans.example.com.tr/',
        '    feed_url: https://ajans.example.com.tr/sitemap.xml',
        '    kind: news_agency',
        '    country: TR',
        '    language: tr',
        '    owner: null',
        extra,
      ].join('\n');
    const plain = parseSourceList('tr.yaml', entry(''));
    assert.deepEqual(plain.problems, []);
    assert.equal(plain.sources[0]!.article_path, null);
    assert.equal(sourceRow(plain.sources[0]!).articlePath, null);
    for (const bad of ['haber/', '/', '""']) {
      const { problems } = parseSourceList('tr.yaml', entry(`    article_path: ${bad}`));
      assert.ok(
        problems.some((p) => p.includes('.article_path')),
        `${bad}: ${problems.join('; ')}`,
      );
    }
  });

  it('schema.json matches the zod schema (run `pnpm --filter @unbiased/db sources:schema`)', () => {
    assert.deepEqual(JSON.parse(readFileSync(schemaPath, 'utf8')), sourceListJsonSchema());
  });

  // `owner` names an entity; descriptions such as "(independent)" or "(state-owned)"
  // belong in a YAML comment (#233). Covers every country (#285).
  it('owners are entity names without descriptions, in every country', () => {
    const all = loadSourceLists(sourcesDir);
    for (const country of ['BE', 'DE', 'ES', 'FR', 'IT', 'PL', 'TR', 'US']) {
      assert.ok(
        all.some((s) => s.country === country),
        `no sources for ${country}`,
      );
    }
    const bad = all
      .filter((s) => s.owner !== null)
      .filter((s) => /[()]|\b(independent|state-owned|family|reader-funded)\b/i.test(s.owner!))
      .map((s) => `${s.name}: ${s.owner}`);
    assert.deepEqual(bad, []);
  });
});

describe('seeding on deploy (#334)', () => {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));

  it('reads SOURCES_DIR when set, else data/sources/ in the repo', () => {
    assert.equal(seedSourcesDir({ SOURCES_DIR: '/app/data/sources' }), '/app/data/sources');
    assert.equal(seedSourcesDir({}), sourcesDir);
    assert.equal(seedSourcesDir({ SOURCES_DIR: '' }), sourcesDir);
  });

  it('the prod migrate service seeds after migrating, from the lists in the API image', () => {
    const compose = parseYaml(readFileSync(`${repo}infra/prod/compose.yml`, 'utf8')) as {
      services: { migrate: { command: string[]; environment: Record<string, string> } };
    };
    const { command, environment } = compose.services.migrate;
    const script = command.join(' ');
    assert.match(script, /node db\/dist\/migrate\.js && node db\/dist\/seed\.js/);
    assert.equal(environment.SOURCES_DIR, '/app/data/sources');

    const dockerfile = readFileSync(`${repo}apps/api/Dockerfile`, 'utf8');
    assert.match(dockerfile, /COPY --from=build \/repo\/data\/sources \.\/data\/sources/);
    assert.match(dockerfile, /WORKDIR \/app/);
  });
});
