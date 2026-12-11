import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { googleDrive } from './drive.mjs';

const MAX_REQUEST = 5 * 1024 * 1024;
const LIMIT = 8;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = value => createHash('sha256').update(value).digest();
const seoulDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
});

function getDay(capturedAt) {
  const parts = Object.fromEntries(seoulDate.formatToParts(new Date(capturedAt)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function codedStem(code) {
  const safe = code.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/^[ .]+|[ .]+$/g, '');
  const name = Array.from(safe).slice(0, 72).join('');
  if (name === code && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) return name;
  return `${name || '코드'}_${SHA(code).toString('hex').slice(0, 10)}`;
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function ledger(path, parentId) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS configuration (parentId TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, driveId TEXT NOT NULL, ready INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS captures (
      id TEXT PRIMARY KEY, day TEXT NOT NULL, code TEXT NOT NULL, capturedAt TEXT NOT NULL,
      digest TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE, seq INTEGER NOT NULL,
      driveId TEXT NOT NULL UNIQUE, sent INTEGER NOT NULL DEFAULT 0, UNIQUE (day, name)
    );
    CREATE INDEX IF NOT EXISTS capture_sequence ON captures(day, code, seq);`);
  const previous = db.prepare('SELECT parentId FROM configuration').get();
  if (previous && previous.parentId !== parentId) {
    db.close();
    throw new Error('This upload database is already assigned to a different Drive folder');
  }
  db.prepare('INSERT OR IGNORE INTO configuration VALUES (?)').run(parentId);
  const findDay = db.prepare('SELECT * FROM days WHERE day = ?');
  const putDay = db.prepare('INSERT OR IGNORE INTO days VALUES (?, ?, ?)');
  const readyDay = db.prepare('UPDATE days SET ready = 1 WHERE day = ?');
  const findCapture = db.prepare('SELECT * FROM captures WHERE id = ?');
  const findSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM captures WHERE day = ? AND code = ?');
  const findName = db.prepare('SELECT 1 FROM captures WHERE day = ? AND name = ?');
  const putCapture = db.prepare(`INSERT INTO captures(id, day, code, capturedAt, digest, name, seq, driveId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const sentCapture = db.prepare('UPDATE captures SET sent = 1 WHERE id = ?');

  function reserve(capture, driveId) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = findCapture.get(capture.id);
      if (previous) {
        db.exec('COMMIT');
        return previous;
      }
      const { id, day, code, capturedAt, digest } = capture;
      const stamp = capturedAt.slice(11, 23).replace(/[^0-9]/g, '');
      const stem = code ? codedStem(code) : `수동_${stamp}_${id.slice(0, 8)}`;
      let seq = code ? findSeq.get(day, code).seq + 1 : 1;
      let name;
      do {
        name = seq === 1 ? `${stem}.jpg` : `${stem}-${String(seq).padStart(2, '0')}.jpg`;
        if (!findName.get(day, name)) break;
        seq++;
      } while (true);
      putCapture.run(id, day, code, capturedAt, digest, name, seq, driveId);
      db.exec('COMMIT');
      return findCapture.get(id);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return { db, findDay, putDay, readyDay, findCapture, reserve, sentCapture };
}

async function readCapture(request) {
  if (!/^multipart\/form-data\s*;/i.test(request.headers['content-type'] || '')) {
    throw new RequestError(415, 'Expected multipart form data');
  }
  if (Number(request.headers['content-length']) > MAX_REQUEST) throw new RequestError(413, 'Photo too large');
  const chunks = [];
  let size = 0;
  // Do not destroy the HTTP socket if an oversized request is rejected in the loop.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_REQUEST) throw new RequestError(413, 'Photo too large');
    chunks.push(chunk);
  }
  let form;
  try {
    form = await new Response(Buffer.concat(chunks, size), {
      headers: { 'Content-Type': request.headers['content-type'] }
    }).formData();
  } catch {
    throw new RequestError(400, 'Invalid form data');
  }
  const id = form.get('id');
  const capturedAt = form.get('capturedAt');
  const code = form.get('code');
  const photo = form.get('photo');
  if (typeof id !== 'string' || !UUID.test(id) || typeof capturedAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(capturedAt) ||
    !Number.isFinite(Date.parse(capturedAt)) || new Date(capturedAt).toISOString() !== capturedAt ||
    typeof code !== 'string' || Buffer.byteLength(code) > 4096 || !(photo instanceof File) || photo.type !== 'image/jpeg') {
    throw new RequestError(422, 'Invalid capture');
  }
  const bytes = Buffer.from(await photo.arrayBuffer());
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) {
    throw new RequestError(422, 'Invalid JPEG');
  }
  return { id, capturedAt, day: getDay(capturedAt), code, photo, digest: SHA(bytes).toString('hex') };
}

export function createUploader(config, drive = googleDrive(config)) {
  const data = ledger(config.dbPath, config.parentId);
  const allowedKey = SHA(`Bearer ${config.uploadKey}`);
  const dayJobs = new Map();
  let active = 0;

  async function dayFolder(day) {
    if (!dayJobs.has(day)) {
      const job = (async () => {
        let saved = data.findDay.get(day);
        if (!saved) {
          const existing = await drive.findDay(day);
          data.putDay.run(day, existing || await drive.generateId(), existing ? 1 : 0);
          saved = data.findDay.get(day);
        }
        if (!saved.ready) {
          await drive.ensureDay(saved.driveId, day);
          data.readyDay.run(day);
        }
        return saved.driveId;
      })().finally(() => dayJobs.delete(day));
      dayJobs.set(day, job);
    }
    return dayJobs.get(day);
  }

  async function upload(capture) {
    // Reserve the Drive ID and filename durably before creating the photo on Drive.
    const record = data.findCapture.get(capture.id) ?? data.reserve(capture, await drive.generateId());
    if (record.digest !== capture.digest || record.code !== capture.code || record.capturedAt !== capture.capturedAt) {
      throw new RequestError(409, 'Capture ID already used');
    }
    if (!record.sent) {
      const folder = await dayFolder(record.day);
      await drive.uploadPhoto(record, folder, capture.photo);
      data.sentCapture.run(record.id);
    }
    return { id: record.id, day: record.day, name: record.name, fileId: record.driveId };
  }

  const server = createServer({ requestTimeout: 35000, headersTimeout: 15000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const reply = (status, body) => {
      if (!request.complete) {
        request.resume();
        if (status === 413) response.setHeader('Connection', 'close');
      }
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body));
    };
    if (request.url === '/healthz' && request.method === 'GET') return reply(200, { ok: true });
    if (request.url !== '/api/captures') return reply(404, { error: 'Not found' });
    response.setHeader('Vary', 'Origin');
    if (request.headers.origin) {
      if (request.headers.origin !== config.appOrigin) return reply(403, { error: 'Origin denied' });
      response.setHeader('Access-Control-Allow-Origin', config.appOrigin);
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600'
      });
      return response.end();
    }
    if (request.method !== 'POST') return reply(405, { error: 'Method not allowed' });
    if (!timingSafeEqual(allowedKey, SHA(request.headers.authorization || ''))) {
      return reply(401, { error: 'Invalid upload key' });
    }
    if (active >= LIMIT) return reply(503, { error: 'Upload busy, retry later' });
    active++;
    try {
      const capture = await readCapture(request);
      return reply(200, await upload(capture));
    } catch (error) {
      if (error instanceof RequestError) return reply(error.status, { error: error.message });
      // Keep capture metadata and authorization out of server logs.
      const upstreamStatus = /^(Google (?:Drive|OAuth) HTTP \d{3})$/.exec(error.message)?.[1];
      console.warn('Upload failed', upstreamStatus || error.name);
      return reply(503, { error: 'Upload unavailable, retry later' });
    } finally {
      active--;
    }
  });
  server.on('close', () => data.db.close());
  return server;
}

function configFromEnv(env, checkOnly) {
  const required = ['DRIVE_PARENT_FOLDER_ID', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'];
  if (!checkOnly) required.push('APP_ORIGIN', 'UPLOAD_KEY', 'UPLOAD_DB_PATH');
  for (const name of required) if (!env[name]) throw new Error(`${name} is required`);
  if (!/^[A-Za-z0-9_-]+$/.test(env.DRIVE_PARENT_FOLDER_ID)) throw new Error('Invalid DRIVE_PARENT_FOLDER_ID');
  if (!checkOnly) {
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(env.UPLOAD_KEY)) throw new Error('Use a random URL-safe UPLOAD_KEY of 32–128 characters');
    const url = new URL(env.APP_ORIGIN);
    const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.origin !== env.APP_ORIGIN || (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:'))) {
      throw new Error('APP_ORIGIN must be an origin without a path or trailing slash');
    }
  }
  return {
    parentId: env.DRIVE_PARENT_FOLDER_ID, clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
    refreshToken: env.GOOGLE_REFRESH_TOKEN, appOrigin: env.APP_ORIGIN, uploadKey: env.UPLOAD_KEY, dbPath: env.UPLOAD_DB_PATH
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const checkOnly = process.argv.includes('--check-drive');
    const config = configFromEnv(process.env, checkOnly);
    if (checkOnly) {
      await googleDrive(config).checkParent();
      console.log('Drive folder authorization verified');
    } else {
      const port = Number(process.env.PORT || 8080);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
      const server = createUploader(config).listen(port, process.env.HOST || '127.0.0.1', () =>
        console.log(`Upload API listening on port ${port}`));
      for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
    }
  } catch (error) {
    // Only print errors produced locally or upstream HTTP status, never raw credentials.
    console.error(error.code || error.message);
    process.exitCode = 1;
  }
}
