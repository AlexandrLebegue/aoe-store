import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AoEFixer } from '../src/aoe-fixer.js';

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

async function startFakeAoE() {
  const calls = { create: [], send: [] };
  let sendAttempts = 0;
  const server = http.createServer(async (req, res) => {
    const send = (status, payload) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };
    const url = new URL(req.url ?? '/', 'http://localhost');
    const body = await readJson(req);
    if (req.method === 'POST' && url.pathname === '/api/sessions') {
      calls.create.push({ headers: req.headers, body, query: Object.fromEntries(url.searchParams) });
      return send(201, {
        id: 'sess-1',
        title: body.title,
        project_path: body.path,
        tool: body.tool,
        status: 'Running',
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/sessions/sess-1/send') {
      sendAttempts += 1;
      calls.send.push({ headers: req.headers, body, attempt: sendAttempts });
      if (sendAttempts === 1) {
        return send(409, { error: 'session_transient', status: 'Starting' });
      }
      return send(200, { sent: true });
    }
    return send(404, { error: 'not_found', message: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    calls,
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

test('AoE fixer : crée une session, envoie le prompt avec l’image et réessaie', { timeout: 30000 }, async (t) => {
  const projectDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aoe-store-fix-project-'));
  const fake = await startFakeAoE();
  t.after(async () => {
    await new Promise((resolve) => fake.server.close(resolve));
    await fs.promises.rm(projectDir, { recursive: true, force: true });
  });

  const fixer = new AoEFixer({
    apiUrl: fake.url,
    apiToken: 'test-token',
    projects: { 'demo-app': projectDir },
    retryDelayMs: 10,
    maxSendAttempts: 4,
    repoTokenPath: '/home/dev/projects/aoe-store/data/publish.token',
  });

  assert.equal(fixer.resolveProjectPath('demo-app'), projectDir);

  const report = {
    id: 'r1',
    kind: 'manual',
    app: 'demo-app',
    appVersion: '1.2.0',
    versionCode: 12,
    message: 'Le bouton Installer plante\nquand on appuie dessus',
    device: { model: 'Pixel 8', android: '15' },
    createdAt: '2026-11-11T10:00:00.000Z',
    imageUrl: '/api/bugreports/r1/image',
  };

  const result = await fixer.fix(report, {
    publicUrl: 'http://store.local:8099',
    storeUrl: 'http://store.local:8099',
  });

  assert.equal(result.status, 'started');
  assert.equal(result.sessionId, 'sess-1');
  assert.equal(result.projectPath, projectDir);
  assert.equal(fake.calls.create.length, 1);
  const created = fake.calls.create[0];
  assert.equal(created.headers.authorization, 'Bearer test-token');
  assert.equal(created.body.path, projectDir);
  assert.equal(created.body.tool, 'opencode');
  assert.equal(created.body.idempotency_key, 'bugreport-r1');
  assert.equal(created.body.worktree_enabled, undefined);
  assert.match(created.body.title, /demo-app/);
  assert.match(created.body.title, /Le bouton Installer plante/);

  assert.equal(fake.calls.send.length, 2);
  assert.equal(fake.calls.send[0].headers.authorization, 'Bearer test-token');
  const prompt = fake.calls.send[1].body.message;
  assert.match(prompt, /Rapport : r1/);
  assert.match(prompt, /Le bouton Installer plante/);
  assert.match(prompt, /http:\/\/store\.local:8099\/api\/bugreports\/r1\/image/);
  assert.match(prompt, /Projet à corriger : /);
  assert.match(prompt, /store-publish/);
  assert.match(prompt, /data\/publish\.token/);
  assert.equal(fake.calls.send[1].body.revive, true);
});

test('AoE fixer : échoue proprement si le projet source est introuvable', { timeout: 30000 }, async (t) => {
  const fake = await startFakeAoE();
  t.after(async () => {
    await new Promise((resolve) => fake.server.close(resolve));
  });
  const fixer = new AoEFixer({
    apiUrl: fake.url,
    apiToken: 'test-token',
    projects: {},
    retryDelayMs: 10,
  });
  const result = await fixer.fix(
    {
      id: 'r2',
      kind: 'manual',
      app: 'application-inexistante-xyz',
      message: 'boom',
      createdAt: '2026-11-11T10:00:00.000Z',
    },
    { publicUrl: 'http://store.local:8099' },
  );
  assert.equal(result.status, 'failed');
  assert.match(result.error, /introuvable/);
  assert.equal(fake.calls.create.length, 0);
});
