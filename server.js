/**
 * server.js — Lightweight static server + Astra DB Data API proxy
 *
 * Zero external dependencies (uses Node.js built-in http, fs, path, fetch).
 * Keeps ASTRA_DB_APPLICATION_TOKEN safe on the server and avoids browser CORS.
 */

'use strict';

const http = require('node:http');
const fs   = require('node:fs');
const path = require('node:path');

/* ── 1. Load .env file (if present) ─────────────────────────────────────── */
const loadEnv = () => {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val   = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
};

loadEnv();

const PORT              = Number(process.env.PORT) || 3000;
const ASTRA_ENDPOINT    = (process.env.ASTRA_DB_API_ENDPOINT || '').replace(/\/+$/, '');
const ASTRA_TOKEN       = process.env.ASTRA_DB_APPLICATION_TOKEN || '';
const ASTRA_KEYSPACE    = process.env.ASTRA_DB_KEYSPACE || 'default_keyspace';
const ASTRA_COLLECTION  = process.env.ASTRA_DB_COLLECTION || 'tasklist_db';
const GEMINI_API_KEY    = process.env.GEMINI_API_KEY || '';
const CACHE_FILE        = path.join(__dirname, 'tasks-cache.json');
const TEXT_EXPORT_FILE  = path.join(__dirname, 'tasks.txt');

const readLocalCache = () => {
  try {
    if (!fs.existsSync(CACHE_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const writeLocalCache = (tasks) => {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(tasks, null, 2), 'utf8');
    const lines = tasks.length
      ? tasks.map((t, i) => `${i + 1}. ${formatTaskSummary(t)}`).join('\n')
      : 'Daftar task kosong.';
    fs.writeFileSync(TEXT_EXPORT_FILE, lines + '\n', 'utf8');
  } catch (err) {
    console.error('[Cache] Failed to write cache files:', err.message);
  }
};

const isAstraConfigured = () =>
  Boolean(ASTRA_ENDPOINT && ASTRA_TOKEN && !ASTRA_ENDPOINT.includes('YOUR_DB_ID'));

/* ── 2. Astra DB Data API Helpers ───────────────────────────────────────── */
let collectionReady = false;

const astraRequest = async (subPath, body) => {
  const url = `${ASTRA_ENDPOINT}/api/json/v1/${ASTRA_KEYSPACE}${subPath}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Token': ASTRA_TOKEN,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.errors?.length) {
    const msg = data.errors?.[0]?.message || `Astra DB HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
};

const ensureCollection = async () => {
  if (collectionReady) return;
  try {
    await astraRequest('', {
      createCollection: { name: ASTRA_COLLECTION },
    });
  } catch (err) {
    // Ignore if collection already exists
    if (!/already exists/i.test(err.message)) throw err;
  }
  collectionReady = true;
};

const formatTaskSummary = (t) => {
  const status = t.done ? 'SELESAI' : 'BELUM';
  const due    = t.due ? `, due: ${t.due}` : '';
  const prio   = t.priority && t.priority !== 'none' ? `, priority: ${t.priority}` : '';
  return `[${status}] ${t.text}${due}${prio}`;
};

/** Generate 3072-d embedding via Gemini API so Astra DB vector search in Langflow finds tasks. */
const embedText = async (text) => {
  if (!GEMINI_API_KEY) return null;
  const models = ['gemini-embedding-2-preview', 'gemini-embedding-001'];
  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: { parts: [{ text }] },
          outputDimensionality: 3072,
        }),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.warn(`[embedText] ${model} failed (${res.status}): ${errBody.slice(0, 160)}`);
        continue;
      }
      const data = await res.json();
      if (Array.isArray(data?.embedding?.values)) return data.embedding.values;
    } catch (err) {
      console.warn(`[embedText] ${model} error:`, err.message);
    }
  }
  return null;
};

const fetchTasksFromAstra = async () => {
  await ensureCollection();
  const data = await astraRequest(`/${ASTRA_COLLECTION}`, {
    find: { filter: {}, options: { limit: 500 } },
  });
  const docs = data?.data?.documents || [];
  return docs.map(({ _id, summary, ...task }) => ({
    ...task,
    id: task.id || _id,
  }));
};

const syncTasksToAstra = async (tasks) => {
  await ensureCollection();
  const ids = tasks.map(t => t.id);

  // Remove tasks that were deleted on the client
  const deleteFilter = ids.length > 0 ? { _id: { $nin: ids } } : {};
  await astraRequest(`/${ASTRA_COLLECTION}`, {
    deleteMany: { filter: deleteFilter },
  });

  // Upsert current tasks
  await Promise.all(
    tasks.map(async (task) => {
      const summary = formatTaskSummary(task);
      const vector  = await embedText(summary);
      const doc = {
        ...task,
        _id: task.id,
        content: summary,
        summary,
        text_content: summary,
      };
      if (vector) doc.$vector = vector;

      return astraRequest(`/${ASTRA_COLLECTION}`, {
        findOneAndUpdate: {
          filter: { _id: task.id },
          update: { $set: doc },
          options: { upsert: true },
        },
      });
    })
  );
  console.log(`[Astra DB] Synced ${tasks.length} task(s) to ${ASTRA_KEYSPACE}.${ASTRA_COLLECTION}`);
};

/* ── 3. HTTP Helpers & Static File Server ───────────────────────────────── */
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
};

const sendJson = (res, status, payload) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
};

const readJsonBody = (req) => new Promise((resolve, reject) => {
  let raw = '';
  req.on('data', chunk => {
    raw += chunk;
    if (raw.length > 1_000_000) {
      reject(new Error('Payload too large'));
      req.destroy();
    }
  });
  req.on('end', () => {
    try { resolve(raw ? JSON.parse(raw) : {}); }
    catch { reject(new Error('Invalid JSON')); }
  });
  req.on('error', reject);
});

const server = http.createServer(async (req, res) => {
  const reqPath = (req.url || '/').split('?')[0];

  // ── API routes ──────────────────────────────────────
  if (reqPath === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, astraConfigured: isAstraConfigured() });
  }

  if (reqPath === '/api/tasks' && req.method === 'GET') {
    if (!isAstraConfigured()) {
      return sendJson(res, 200, { ok: true, configured: false, tasks: readLocalCache() });
    }
    try {
      const tasks = await fetchTasksFromAstra();
      console.log(`[Astra DB] Loaded ${tasks.length} task(s)`);
      if (tasks.length > 0) writeLocalCache(tasks);
      return sendJson(res, 200, { ok: true, configured: true, tasks });
    } catch (err) {
      console.error('[Astra DB] GET /api/tasks error (using local cache fallback):', err.message);
      return sendJson(res, 200, { ok: true, configured: true, astraError: err.message, tasks: readLocalCache() });
    }
  }

  if (reqPath === '/api/tasks/text' && req.method === 'GET') {
    let tasks = [];
    if (isAstraConfigured()) {
      try {
        tasks = await fetchTasksFromAstra();
        if (tasks.length > 0) writeLocalCache(tasks);
      } catch (err) {
        console.error('[Astra DB] GET /api/tasks/text error (using local cache fallback):', err.message);
        tasks = readLocalCache();
      }
    } else {
      tasks = readLocalCache();
    }
    const text = tasks.length
      ? tasks.map((t, i) => `${i + 1}. ${formatTaskSummary(t)}`).join('\n')
      : 'Daftar task kosong.';
    return sendJson(res, 200, { total: tasks.length, daftar_task: text });
  }

  if (reqPath === '/api/tasks/sync' && req.method === 'PUT') {
    try {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.tasks)) {
        return sendJson(res, 400, { error: 'tasks must be an array' });
      }
      writeLocalCache(body.tasks);
      if (!isAstraConfigured()) {
        return sendJson(res, 200, { ok: true, configured: false, synced: true });
      }
      try {
        await syncTasksToAstra(body.tasks);
        return sendJson(res, 200, { ok: true, configured: true, synced: true });
      } catch (err) {
        console.error('[Astra DB] PUT /api/tasks/sync error (saved to local cache):', err.message);
        return sendJson(res, 200, { ok: true, configured: true, synced: false, astraError: err.message });
      }
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  // ── Static files ────────────────────────────────────
  const safePath = path.normalize(reqPath === '/' ? '/index.html' : reqPath);
  const filePath = path.join(__dirname, safePath);

  if (!filePath.startsWith(__dirname) || safePath.includes('.env')) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
});

server.listen(PORT, () => {
  console.log(`Task List server running at http://localhost:${PORT}`);
  console.log(`Astra DB sync: ${isAstraConfigured() ? `ENABLED (${ASTRA_KEYSPACE}.${ASTRA_COLLECTION})` : 'NOT CONFIGURED (using localStorage only)'}`);
  console.log(`Gemini embedding: ${GEMINI_API_KEY ? 'ENABLED' : 'NOT SET (vector search in Langflow Astra DB will not match)'}`);
});
