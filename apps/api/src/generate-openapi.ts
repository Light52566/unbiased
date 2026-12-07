// Build step: writes the OpenAPI document to dist/openapi.json.
// Run by `pnpm build` after tsc, so the spec always matches the compiled routes.
import { writeFileSync } from 'node:fs';
import { buildOpenApiDocument } from './app.js';

const out = new URL('./openapi.json', import.meta.url);
writeFileSync(out, `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`);
console.warn(`wrote ${out.pathname}`);
