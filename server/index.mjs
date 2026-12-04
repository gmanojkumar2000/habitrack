import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import {
  clearState, getSchema, getState, initDatabase, isValidPin, replaceState, setParentPin, verifyParentPin
} from './database.mjs';

const MAX_BODY_BYTES = 1_000_000;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_PIN_FAILURES = 5;
const PIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const STATE_KEYS = [
  'settings', 'users', 'currentUser', 'habitTemplates', 'dailyEntries',
  'adHocEntries', 'rewardTemplates', 'earnedBadges', 'quotes'
];
const ARRAY_STATE_KEYS = [
  'users', 'habitTemplates', 'dailyEntries', 'adHocEntries', 'rewardTemplates', 'earnedBadges', 'quotes'
];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function createParentAuth() {
  const tokens = new Map();
  let failures = [];

  const pruneFailures = (now) => {
    failures = failures.filter((at) => now - at < PIN_FAILURE_WINDOW_MS);
  };

  return {
    isLimited(now = Date.now()) {
      pruneFailures(now);
      return failures.length >= MAX_PIN_FAILURES;
    },
    recordFailure(now = Date.now()) {
      pruneFailures(now);
      failures.push(now);
    },
    issueToken(now = Date.now()) {
      const token = crypto.randomBytes(32).toString('hex');
      tokens.set(token, now + TOKEN_TTL_MS);
      return token;
    },
    isValidToken(token, now = Date.now()) {
      if (typeof token !== 'string') return false;
      const expiresAt = tokens.get(token);
      if (expiresAt === undefined) return false;
      if (expiresAt <= now) {
        tokens.delete(token);
        return false;
      }
      return true;
    }
  };
}

function validateStateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'State must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (!STATE_KEYS.includes(key)) throw new HttpError(400, `Unexpected key: ${key}`);
  }
  for (const key of ARRAY_STATE_KEYS) {
    if (key in body && !Array.isArray(body[key])) throw new HttpError(400, `${key} must be an array`);
  }
  if ('settings' in body && (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings))) {
    throw new HttpError(400, 'settings must be an object');
  }
  if (body.currentUser != null && typeof body.currentUser !== 'object') {
    throw new HttpError(400, 'currentUser must be an object or null');
  }
}

function stripPinFields(body) {
  if (body.settings) {
    const settings = { ...body.settings };
    for (const key of Object.keys(settings)) {
      if (/pin/i.test(key)) delete settings[key];
    }
    return { ...body, settings };
  }
  return body;
}

const defaultStaticDir = fs.existsSync(path.join(process.cwd(), 'www')) ? 'www' : 'dist';

const contentTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

export async function startApiServer(options = {}) {
  const port = Number(options.port ?? (process.env.PORT || 3020));
  const host = options.host || process.env.HOST || '0.0.0.0';
  const serveStatic = options.serveStatic ?? true;
  const distDir = path.resolve(options.distDir || path.join(process.cwd(), defaultStaticDir));
  const database = await initDatabase(options.database || {});
  const auth = createParentAuth();

  const server = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

      if (requestUrl.pathname.startsWith('/api/')) {
        await handleApiRequest(req, res, requestUrl, database.dbPath, auth);
        return;
      }

      if (serveStatic) {
        serveDist(res, distDir, requestUrl.pathname);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      console.error(error);
      sendJson(res, 500, { error: error.message || 'Server error' });
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  console.log(`Habitrack API listening on http://${host}:${port}`);
  console.log(`SQLite database: ${database.dbPath}`);

  return server;
}

async function handleApiRequest(req, res, requestUrl, dbPath, auth) {
  if (req.method === 'GET' && requestUrl.pathname === '/api/health') {
    sendJson(res, 200, { ok: true, dbPath });
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/api/schema') {
    sendJson(res, 200, { schema: getSchema() });
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/api/state') {
    sendJson(res, 200, getState());
    return;
  }

  if (req.method === 'PUT' && requestUrl.pathname === '/api/state') {
    const state = await readJson(req);
    validateStateBody(state);
    sendJson(res, 200, replaceState(stripPinFields(state)));
    return;
  }

  if (req.method === 'POST' && requestUrl.pathname === '/api/parent/verify') {
    const { pin } = (await readJson(req)) || {};
    if (auth.isLimited()) {
      sendJson(res, 429, { error: 'Too many incorrect PIN attempts. Try again later.' });
      return;
    }
    if (!verifyParentPin(pin)) {
      auth.recordFailure();
      sendJson(res, 401, { ok: false, error: 'Incorrect PIN' });
      return;
    }
    sendJson(res, 200, { ok: true, token: auth.issueToken() });
    return;
  }

  if (req.method === 'POST' && requestUrl.pathname === '/api/parent/pin') {
    const { currentPin, newPin } = (await readJson(req)) || {};
    if (auth.isLimited()) {
      sendJson(res, 429, { error: 'Too many incorrect PIN attempts. Try again later.' });
      return;
    }
    if (!verifyParentPin(currentPin)) {
      auth.recordFailure();
      sendJson(res, 401, { ok: false, error: 'Incorrect PIN' });
      return;
    }
    if (!isValidPin(newPin)) {
      sendJson(res, 400, { ok: false, error: 'PIN must be 4-8 digits' });
      return;
    }
    setParentPin(newPin);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'DELETE' && requestUrl.pathname === '/api/state') {
    if (!auth.isValidToken(req.headers['x-parent-token'])) {
      sendJson(res, 401, { error: 'Parent token required' });
      return;
    }
    sendJson(res, 200, clearState());
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

function serveDist(res, distDir, pathname) {
  const normalizedPath = pathname === '/' ? '/index.html' : pathname;
  const requestedPath = path.normalize(decodeURIComponent(normalizedPath)).replace(/^[/\\]+/, '');
  let filePath = path.join(distDir, requestedPath);

  if (!filePath.startsWith(distDir)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(distDir, 'index.html');
  }

  if (!fs.existsSync(filePath)) {
    sendJson(res, 404, { error: 'Build output not found. Run npm run build first.' });
    return;
  }

  const fileName = path.basename(filePath);
  const headers = {
    'Content-Type': contentTypes[path.extname(filePath)] || 'application/octet-stream'
  };

  if (['index.html', 'registerSW.js', 'sw.js', 'manifest.webmanifest'].includes(fileName)) {
    headers['Cache-Control'] = 'no-store';
  }

  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large');
    }
    chunks.push(chunk);
  }

  const body = Buffer.concat(chunks).toString('utf8');
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

const isDirectRun = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  startApiServer();
}
