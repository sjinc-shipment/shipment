import { randomUUID } from 'node:crypto';

const folderMime = 'application/vnd.google-apps.folder';
const driveBase = 'https://www.googleapis.com/drive/v3';
const fileFields = 'id,name,mimeType,parents,trashed,appProperties';

export function googleDrive(config, http = fetch) {
  let accessToken;
  let validUntil = 0;
  let refresh;

  async function token() {
    if (validUntil > Date.now()) return accessToken;
    refresh ??= (async () => {
      const reply = await http('https://oauth2.googleapis.com/token', {
        method: 'POST', signal: AbortSignal.timeout(12000),
        body: new URLSearchParams({
          client_id: config.clientId, client_secret: config.clientSecret,
          refresh_token: config.refreshToken, grant_type: 'refresh_token'
        })
      });
      if (!reply.ok) throw new Error(`Google OAuth HTTP ${reply.status}`);
      const data = await reply.json();
      if (!data.access_token) throw new Error('Google OAuth token missing');
      accessToken = data.access_token;
      validUntil = Date.now() + Math.max(0, (Number(data.expires_in) - 60) * 1000);
      return accessToken;
    })().finally(() => { refresh = undefined; });
    return refresh;
  }

  async function call(url, init = {}, conflictOK = false) {
    const bearer = await token();
    const reply = await http(url, {
      ...init, signal: AbortSignal.timeout(20000),
      headers: { ...init.headers, Authorization: `Bearer ${bearer}` }
    });
    if (reply.status === 401 && bearer === accessToken) validUntil = 0;
    if (conflictOK && reply.status === 409) return null;
    if (!reply.ok) throw new Error(`Google Drive HTTP ${reply.status}`);
    return reply.json();
  }

  const fileURL = (id, fields = fileFields) =>
    `${driveBase}/files/${encodeURIComponent(id)}?${new URLSearchParams({ fields })}`;

  async function checkParent() {
    const folder = await call(fileURL(config.parentId, 'id,mimeType,trashed,capabilities(canAddChildren)'));
    if (folder.id !== config.parentId || folder.trashed || folder.mimeType !== folderMime || !folder.capabilities?.canAddChildren) {
      throw new Error('Configured Drive folder is unavailable or does not accept uploads');
    }
  }

  async function findDay(day) {
    const params = new URLSearchParams({
      q: `'${config.parentId}' in parents and name = '${day}' and mimeType = '${folderMime}' and trashed = false`,
      fields: 'nextPageToken,files(id)', orderBy: 'createdTime', pageSize: '10'
    });
    while (true) {
      const result = await call(`${driveBase}/files?${params}`);
      if (result.files?.length) return result.files[0].id;
      if (!result.nextPageToken) return null;
      params.set('pageToken', result.nextPageToken);
    }
  }

  async function generateId() {
    const { ids } = await call(`${driveBase}/files/generateIds?count=1&space=drive`);
    if (!ids?.[0]) throw new Error('Google Drive ID missing');
    return ids[0];
  }

  async function ensureDay(id, day) {
    const metadata = { id, name: day, mimeType: folderMime, parents: [config.parentId] };
    const created = await call(`${driveBase}/files?fields=${fileFields}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metadata)
    }, true);
    const folder = created ?? await call(fileURL(id));
    if (folder.id !== id || folder.name !== day || folder.mimeType !== folderMime || folder.trashed ||
      !folder.parents?.includes(config.parentId)) throw new Error('Drive date folder verification failed');
  }

  async function uploadPhoto(record, dayFolder, photo) {
    const metadata = {
      id: record.driveId, name: record.name, mimeType: 'image/jpeg', parents: [dayFolder],
      description: JSON.stringify({ code: record.code, capturedAt: record.capturedAt, day: record.day }),
      appProperties: { shipmentCapture: record.id }
    };
    const boundary = `shipment_${randomUUID()}`;
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
      `--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`, photo, `\r\n--${boundary}--\r\n`
    ]);
    const created = await call(`https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=${fileFields}`, {
      method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body
    }, true);
    const file = created ?? await call(fileURL(record.driveId));
    if (file.id !== record.driveId || file.mimeType !== 'image/jpeg' || file.trashed ||
      !file.parents?.includes(dayFolder) || file.appProperties?.shipmentCapture !== record.id) {
      throw new Error('Drive photo verification failed');
    }
  }

  return { checkParent, findDay, generateId, ensureDay, uploadPhoto };
}
