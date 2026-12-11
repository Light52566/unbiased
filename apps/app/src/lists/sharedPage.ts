import { ApiError, createApiClient, ShareTokenSchema, type SharedList } from '@unbiased/shared';

import en from '@/i18n/en.json';
import tr from '@/i18n/tr.json';

/** Brand name; not translated. */
const SITE_NAME = 'Unbiased';
const FETCH_TIMEOUT_MS = 3000;

// The page is plain server-rendered HTML, so it reads the i18n files directly instead of
// going through i18next (which picks the device language, not the visitor's).
const STRINGS = { en, tr } as const;
type PageLocale = keyof typeof STRINGS;

/** The visitor's first `Accept-Language` we have strings for, else English. */
export function pickLocale(acceptLanguage: string | null): PageLocale {
  const tags = (acceptLanguage ?? '')
    .split(',')
    .map((part) => {
      const [tag = '', ...params] = part.trim().split(';');
      const q = params.find((p) => p.trim().startsWith('q='));
      return { lang: tag.split('-')[0]!.toLowerCase(), q: q ? Number(q.trim().slice(2)) : 1 };
    })
    .filter((t) => t.q > 0)
    .sort((a, b) => b.q - a.q);
  return tags.map((t) => t.lang).find((l): l is PageLocale => Object.hasOwn(STRINGS, l)) ?? 'en';
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);

const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? '');

const formatDate = (iso: string, locale: PageLocale) =>
  new Date(iso).toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric' });

function page(locale: PageLocale, title: string, body: string): string {
  const s = STRINGS[locale].lists.shared;
  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,sans-serif;max-width:40rem;margin:0 auto;padding:1.5rem;line-height:1.5;color:#1a1a1a;background:#fff}
@media (prefers-color-scheme:dark){body{color:#eee;background:#121212}a{color:#8ab4f8}}
ol{padding:0;list-style:none}li{margin:0 0 1rem}small,.muted{color:#777}
</style>
</head>
<body>
<p class="muted">${escapeHtml(s.heading)}</p>
${body}
<p><a href="/">${escapeHtml(s.openApp)}</a></p>
</body>
</html>
`;
}

/** The HTML of a shared list. Every value from the API is escaped. */
export function renderSharedList(list: SharedList, locale: PageLocale): string {
  const strings = STRINGS[locale].lists;
  const name = list.isDefault ? strings.defaultName : list.name;
  const plural = new Intl.PluralRules(locale).select(list.items.length) === 'one' ? 'one' : 'other';
  const count = fill(strings[`count_${plural}`], { count: String(list.items.length) });
  const items = list.items
    .map(({ article }) => {
      const meta = `${article.source.name} · ${formatDate(article.publishedAt, locale)}`;
      // The story page shows the bias scores; the title keeps the article's own language.
      return `<li lang="${escapeHtml(article.language)}"><a href="/story/${encodeURIComponent(article.id)}">${escapeHtml(article.title)}</a><br><small>${escapeHtml(meta)}</small></li>`;
    })
    .join('\n');
  const body = `<h1>${escapeHtml(name)}</h1>
<p class="muted">${escapeHtml(count)} · ${escapeHtml(fill(strings.shared.updated, { date: formatDate(list.updatedAt, locale) }))}</p>
${list.items.length ? `<ol>\n${items}\n</ol>` : `<p>${escapeHtml(strings.shared.empty)}</p>`}`;
  return page(locale, `${name} · ${SITE_NAME}`, body);
}

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  // A revoked link must stop working at once, so nothing caches the page.
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
  // Links out must not carry the secret token in the Referer header.
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
};

interface LoadOptions {
  /** API base URL reachable from the web server (`API_INTERNAL_URL`). */
  apiUrl: string | undefined;
  acceptLanguage: string | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * The response for `/shared/<token>`: the list, 404 for a revoked, unknown or malformed token,
 * 503 when the API cannot be reached. Never throws.
 */
export async function sharedListResponse(
  token: string | undefined,
  { apiUrl, acceptLanguage, fetch: customFetch, timeoutMs = FETCH_TIMEOUT_MS }: LoadOptions,
): Promise<Response> {
  const locale = pickLocale(acceptLanguage);
  const s = STRINGS[locale].lists.shared;
  const error = (status: number, message: string) =>
    new Response(page(locale, SITE_NAME, `<p>${escapeHtml(message)}</p>`), {
      status,
      headers: HEADERS,
    });

  if (!ShareTokenSchema.safeParse(token).success) return error(404, s.notFound);
  if (!apiUrl) return error(503, s.unavailable);
  try {
    const api = createApiClient({ baseUrl: apiUrl, fetch: customFetch });
    const list = await api.getSharedList(token!, { signal: AbortSignal.timeout(timeoutMs) });
    return new Response(renderSharedList(list, locale), { status: 200, headers: HEADERS });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return error(404, s.notFound);
    return error(503, s.unavailable);
  }
}
