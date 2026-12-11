import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { test } from 'node:test';
import { googleDrive } from './drive.mjs';
import { createUploader } from './server.mjs';

const folderMime = 'application/vnd.google-apps.folder';
const photo = new Blob([Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)], { type: 'image/jpeg' });

test('retries after a lost Drive reply, reuses the day folder, and names separate captures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shipment-upload-'));
  const config = {
    parentId: 'test_parent', dbPath: join(dir, 'uploads.sqlite'), uploadKey: 'fixture-key-1234567890-fixture-key-0',
    appOrigin: 'https://example.invalid', clientId: 'fake-client', clientSecret: 'fake-secret', refreshToken: 'fake-token'
  };
  const files = new Map([[config.parentId, {
    id: config.parentId, mimeType: folderMime, capabilities: { canAddChildren: true }
  }], ['old-day-id', { id: 'old-day-id', name: '2026-12-12', mimeType: folderMime, parents: [config.parentId] }]]);
  const jpegAttempts = [];
  const folderAttempts = [];
  let ids = 0;
  let tokenExchanges = 0;
  let loseFolderReply = true;
  let losePhotoReply = true;

  const drive = googleDrive(config, async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'oauth2.googleapis.com') {
      assert.equal(options.body.get('grant_type'), 'refresh_token');
      assert.equal(options.body.get('refresh_token'), config.refreshToken);
      tokenExchanges++;
      return Response.json({ access_token: 'mock-bearer', expires_in: 3600 });
    }
    assert.equal(options.headers.Authorization, 'Bearer mock-bearer');
    if (url.pathname.endsWith('/generateIds')) return Response.json({ ids: [`mock-${++ids}`] });
    if (url.pathname.includes('/upload/')) {
      const body = Buffer.from(await options.body.arrayBuffer());
      const json = body.toString('utf8').split('\r\n')[3];
      const meta = JSON.parse(json);
      assert.ok(body.includes(Buffer.from(await photo.arrayBuffer())));
      assert.equal(meta.description, JSON.stringify(JSON.parse(meta.description)));
      jpegAttempts.push(meta.id);
      if (files.has(meta.id)) return Response.json({}, { status: 409 });
      files.set(meta.id, meta);
      if (losePhotoReply) {
        losePhotoReply = false;
        throw new TypeError('Synthetic lost response after photo creation');
      }
      return Response.json(meta);
    }
    if (url.pathname.endsWith('/files') && options.method === 'POST') {
      const meta = JSON.parse(options.body);
      folderAttempts.push(meta.id);
      if (files.has(meta.id)) return Response.json({}, { status: 409 });
      files.set(meta.id, meta);
      if (loseFolderReply) {
        loseFolderReply = false;
        throw new TypeError('Synthetic lost response after folder creation');
      }
      return Response.json(meta);
    }
    if (url.pathname.endsWith('/files')) {
      const query = url.searchParams.get('q');
      assert.ok(query.startsWith(`'${config.parentId}' in parents`));
      const day = query.match(/name = '(\d{4}-\d\d-\d\d)'/)[1];
      return Response.json({ files: [...files.values()].filter(file => file.name === day) });
    }
    const file = files.get(url.pathname.split('/').at(-1));
    return file ? Response.json(file) : Response.json({}, { status: 404 });
  });

  let server;
  async function listen() {
    server = createUploader(config, drive).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}/api/captures`;
  }

  async function close() {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server = undefined;
  }

  function send(url, { id, capturedAt, code }, key = config.uploadKey, origin = config.appOrigin) {
    const body = new FormData();
    body.set('id', id);
    body.set('capturedAt', capturedAt);
    body.set('code', code);
    body.set('photo', photo, 'test.jpg');
    return fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${key}`, Origin: origin }, body });
  }

  try {
    await drive.checkParent();
    let url = await listen();
    const capture = { id: randomUUID(), capturedAt: '2026-12-11T14:59:59.999Z', code: 'SJ-001' };
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: config.appOrigin } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), config.appOrigin);
    assert.equal((await send(url, capture, 'bad-key')).status, 401);
    assert.equal((await send(url, capture, config.uploadKey, 'https://wrong.invalid')).status, 403);
    assert.equal((await send(url, capture)).status, 503);
    await close();
    url = await listen();
    assert.equal((await send(url, capture)).status, 503);
    await close();
    url = await listen();
    const retry = await send(url, capture);
    assert.equal(retry.status, 200);
    const result = await retry.json();
    assert.equal(result.day, '2026-12-11');
    assert.equal(result.name, 'SJ-001.jpg');
    assert.deepEqual(folderAttempts, [folderAttempts[0], folderAttempts[0]]);
    assert.deepEqual(jpegAttempts, [result.fileId, result.fileId]);
    assert.deepEqual(await (await send(url, capture)).json(), result);
    assert.equal((await send(url, { ...capture, code: 'different' })).status, 409);
    const repeats = await Promise.all([0, 1].map(async () => {
      const response = await send(url, { ...capture, id: randomUUID() });
      assert.equal(response.status, 200);
      return response.json();
    }));
    assert.deepEqual(repeats.map(item => item.name).sort(), ['SJ-001-02.jpg', 'SJ-001-03.jpg']);
    const next = await send(url, { ...capture, id: randomUUID(), capturedAt: '2026-12-11T15:00:00.000Z' });
    assert.equal(next.status, 200);
    const afterMidnight = await next.json();
    assert.equal(afterMidnight.day, '2026-12-12');
    assert.equal(afterMidnight.name, 'SJ-001.jpg');
    assert.deepEqual(files.get(afterMidnight.fileId).parents, ['old-day-id']);
    assert.deepEqual(JSON.parse(files.get(result.fileId).description), {
      code: capture.code, capturedAt: capture.capturedAt, day: result.day
    });
    assert.equal([...files.values()].filter(item => item.mimeType === 'image/jpeg').length, 4);
    assert.equal(tokenExchanges, 1);
  } finally {
    if (server) await close();
    await rm(dir, { recursive: true, force: true });
  }
});
