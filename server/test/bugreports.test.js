import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStoreServer } from '../src/index.js';

async function startServer(t) {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aoe-store-reports-'));
  const { server, reports } = await createStoreServer({ dataDir, aoeFixer: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });
  return { base, reports };
}

function postReport(base, key, report) {
  return fetch(`${base}/api/bugreports`, {
    method: 'POST',
    headers: { 'X-Report-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(report),
  });
}

test('rapports de bug : clé, doublon, liste et détail', async (t) => {
  const { base, reports } = await startServer(t);
  assert.match(reports.token, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(reports.tokenPath).mode & 0o777, 0o600);

  const report = {
    id: 't1',
    kind: 'crash',
    message: 'boom',
    stacktrace: 'at a()',
    createdAt: '2026-11-11T10:00:00Z',
  };

  const unauthorized = await postReport(base, 'mauvaise-cle', report);
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).error.code, 'unauthorized');

  const created = await postReport(base, reports.token, report);
  assert.equal(created.status, 201);
  const first = await created.json();
  assert.equal(first.id, 't1');
  assert.equal(first.duplicate, false);
  assert.match(first.fingerprint, /^[0-9a-f]{64}$/);

  const duplicate = await postReport(base, reports.token, report);
  assert.equal(duplicate.status, 201);
  assert.equal((await duplicate.json()).duplicate, true);

  const list = await fetch(`${base}/api/bugreports`);
  assert.equal(list.status, 200);
  const listed = await list.json();
  assert.equal(listed.count, 1);
  assert.equal(listed.reports[0].id, 't1');
  assert.equal(listed.reports[0].message, 'boom');
  assert.equal('stacktrace' in listed.reports[0], false);

  const detail = await fetch(`${base}/api/bugreports/t1`);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).stacktrace, 'at a()');

  const missing = await fetch(`${base}/api/bugreports/inconnu`);
  assert.equal(missing.status, 404);

  const badSince = await fetch(`${base}/api/bugreports?since=pas-une-date`);
  assert.equal(badSince.status, 400);

  const filtered = await fetch(`${base}/api/bugreports?since=2027-01-01T00:00:00Z`);
  assert.deepEqual(await filtered.json(), { reports: [], count: 0 });

  const tooLarge = await fetch(`${base}/api/bugreports`, {
    method: 'POST',
    headers: { 'X-Report-Key': reports.token, 'Content-Type': 'application/json' },
    body: 'x'.repeat(64 * 1024 + 1),
  });
  assert.equal(tooLarge.status, 413);
});

test('rapports de bug : le catalogue reste disponible', async (t) => {
  const { base } = await startServer(t);
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', apps: 0 });
  const apps = await fetch(`${base}/api/apps`);
  assert.equal(apps.status, 200);
  assert.deepEqual(await apps.json(), []);
});


const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1ZcAAAAASUVORK5CYII=',
  'base64',
);

test('rapports manuels : image + texte, lecture et image servie', async (t) => {
  const { base } = await startServer(t);
  const form = new FormData();
  form.append(
    'meta',
    JSON.stringify({
      message: 'Le bouton Installer plante au démarrage',
      app: 'aoe-store',
      appVersion: '1.0.3',
      versionCode: 4,
      device: { model: 'Pixel 8', android: '15' },
    }),
  );
  form.append('image', new Blob([TINY_PNG], { type: 'image/png' }), 'capture.png');

  const created = await fetch(`${base}/api/bugreports`, { method: 'POST', body: form });
  assert.equal(created.status, 201);
  const payload = await created.json();
  assert.equal(payload.duplicate, false);
  assert.equal(payload.agent.status, 'disabled');
  assert.match(payload.id, /^[A-Za-z0-9._-]+$/);
  assert.equal(payload.imageUrl, `/api/bugreports/${payload.id}/image`);

  const detail = await fetch(`${base}${payload.reportUrl}`);
  assert.equal(detail.status, 200);
  const report = await detail.json();
  assert.equal(report.message, 'Le bouton Installer plante au démarrage');
  assert.equal(report.app, 'aoe-store');
  assert.equal(report.appVersion, '1.0.3');
  assert.equal(report.versionCode, 4);
  assert.equal(report.device.model, 'Pixel 8');
  assert.equal(report.imageUrl, `/api/bugreports/${payload.id}/image`);
  assert.equal('imageFile' in report, false);

  const image = await fetch(`${base}${payload.imageUrl}`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(Number(image.headers.get('content-length')), TINY_PNG.length);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), TINY_PNG);

  const metaOnly = new FormData();
  metaOnly.append('meta', JSON.stringify({ message: 'Sans image', app: 'aoe-store' }));
  const missingImage = await fetch(`${base}/api/bugreports`, { method: 'POST', body: metaOnly });
  assert.equal(missingImage.status, 400);
  assert.equal((await missingImage.json()).error.code, 'missing_image');

  const badImage = new FormData();
  badImage.append('meta', JSON.stringify({ message: 'Image invalide', app: 'aoe-store' }));
  badImage.append('image', new Blob(['pas une image'], { type: 'text/plain' }), 'bad.txt');
  const invalidImage = await fetch(`${base}/api/bugreports`, { method: 'POST', body: badImage });
  assert.equal(invalidImage.status, 400);
  assert.equal((await invalidImage.json()).error.code, 'invalid_image');

  const emptyText = new FormData();
  emptyText.append('meta', JSON.stringify({ message: '   ', app: 'aoe-store' }));
  emptyText.append('image', new Blob([TINY_PNG], { type: 'image/png' }), 'capture.png');
  const missingText = await fetch(`${base}/api/bugreports`, { method: 'POST', body: emptyText });
  assert.equal(missingText.status, 400);
  assert.equal((await missingText.json()).error.code, 'validation_error');
});

test('rapports manuels : clé requise si configurée et limite de débit', async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aoe-store-reports-key-'));
  const { server, reports } = await createStoreServer({
    dataDir,
    aoeFixer: false,
    reportOptions: { requireKeyForManual: true, manualRateLimit: 1 },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  const buildForm = () => {
    const form = new FormData();
    form.append('meta', JSON.stringify({ message: 'Bug avec clé', app: 'aoe-store' }));
    form.append('image', new Blob([TINY_PNG], { type: 'image/png' }), 'capture.png');
    return form;
  };

  const unauthorized = await fetch(`${base}/api/bugreports`, { method: 'POST', body: buildForm() });
  assert.equal(unauthorized.status, 401);

  const created = await fetch(`${base}/api/bugreports`, {
    method: 'POST',
    headers: { 'X-Report-Key': reports.token },
    body: buildForm(),
  });
  assert.equal(created.status, 201);

  const limited = await fetch(`${base}/api/bugreports`, {
    method: 'POST',
    headers: { 'X-Report-Key': reports.token },
    body: buildForm(),
  });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'rate_limited');
});

test('rapports manuels : déclenche l’agent une seule fois et persiste son statut', async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aoe-store-reports-fixer-'));
  const calls = [];
  const fixer = {
    async fix(report, context) {
      calls.push({ report, context });
      return {
        status: 'started',
        sessionId: 'agent-session-1',
        sessionTitle: 'Corriger aoe-store',
        projectPath: '/home/dev/projects/aoe-store',
        startedAt: new Date().toISOString(),
      };
    },
  };
  const { server } = await createStoreServer({ dataDir, aoeFixer: fixer });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  const buildForm = () => {
    const form = new FormData();
    form.append('meta', JSON.stringify({ message: 'Le bouton plante', app: 'aoe-store' }));
    form.append('image', new Blob([TINY_PNG], { type: 'image/png' }), 'capture.png');
    return form;
  };

  const created = await fetch(`${base}/api/bugreports`, { method: 'POST', body: buildForm() });
  assert.equal(created.status, 201);
  const payload = await created.json();
  assert.equal(payload.agent.status, 'started');
  assert.equal(payload.agent.sessionId, 'agent-session-1');
  assert.equal(payload.status, 'agent_started');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].report.id, payload.id);
  assert.equal(calls[0].report.app, 'aoe-store');
  assert.match(calls[0].context.publicUrl, /^http:\/\/127\.0\.0\.1:/);

  const detail = await (await fetch(`${base}${payload.reportUrl}`)).json();
  assert.equal(detail.agent.status, 'started');
  assert.equal(detail.agent.sessionId, 'agent-session-1');
  assert.equal(detail.status, 'agent_started');

  const duplicate = await fetch(`${base}/api/bugreports`, { method: 'POST', body: buildForm() });
  assert.equal(duplicate.status, 201);
  const duplicatePayload = await duplicate.json();
  assert.equal(duplicatePayload.duplicate, true);
  assert.equal(duplicatePayload.agent.status, 'duplicate');
  assert.equal(calls.length, 1);
});
