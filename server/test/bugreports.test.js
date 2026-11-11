import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStoreServer } from '../src/index.js';

async function startServer(t) {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aoe-store-reports-'));
  const { server, reports } = await createStoreServer({ dataDir });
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
