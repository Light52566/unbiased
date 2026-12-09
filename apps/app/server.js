// Web server for `web.output: "server"` (infra/prod/web.Dockerfile runs it).
// Files under dist/client are served as they are; every other path goes to Expo Router,
// which renders the page per request (story pages get their link-preview tags there).
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

/**
 * The file under `clientDir` that a request path names, or null when there is none.
 * Paths that leave `clientDir` (`..`, encoded or not) and directories give null.
 */
function resolveStaticFile(clientDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const root = path.resolve(clientDir);
  const file = path.resolve(root, `.${path.posix.normalize(`/${decoded}`)}`);
  if (!file.startsWith(root + path.sep)) return null;
  try {
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

function createServer(distDir) {
  const clientDir = path.join(distDir, 'client');
  const { createRequestHandler } = require('expo-server/adapter/http');
  const expo = createRequestHandler({ build: path.join(distDir, 'server') });

  return http.createServer((req, res) => {
    const file =
      req.method === 'GET' || req.method === 'HEAD'
        ? resolveStaticFile(clientDir, req.url ?? '/')
        : null;
    if (file) {
      const hashed = file.includes(`${path.sep}_expo${path.sep}`);
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
        // Bundles have content hashes in their names; other files may change per deploy.
        'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
      return;
    }
    expo(req, res, (error) => {
      if (error) console.error(error);
      if (!res.headersSent) res.writeHead(error ? 500 : 404);
      res.end();
    });
  });
}

module.exports = { createServer, resolveStaticFile };

if (require.main === module) {
  const port = Number(process.env.PORT || 80);
  createServer(path.join(__dirname, 'dist')).listen(port, () => {
    process.stdout.write(`web listening on :${port}\n`);
  });
}
