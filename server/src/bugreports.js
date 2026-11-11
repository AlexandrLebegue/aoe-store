import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './errors.js';

const MAX_BODY_BYTES = 64 * 1024;
const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const KINDS = new Set(['crash', 'error', 'manual']);
const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function requireId(value) {
  if (typeof value !== 'string' || !ID_RE.test(value) || value === '.' || value === '..') {
    throw new HttpError(400, 'invalid_report_id', 'Identifiant de rapport invalide');
  }
  return value;
}

function firstFrame(stacktrace) {
  if (typeof stacktrace !== 'string') return '';
  return (
    stacktrace
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  );
}

export function fingerprintOf(kind, message, stacktrace) {
  return crypto
    .createHash('sha256')
    .update(`${kind}${message}${firstFrame(stacktrace)}`)
    .digest('hex');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new HttpError(413, 'report_too_large', 'Rapport trop volumineux (maximum 64 Ko)'));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => {
      reject(new HttpError(400, 'invalid_body', 'Corps de requête illisible'));
    });
  });
}

function parseReport(raw) {
  let report;
  try {
    report = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Le rapport n’est pas un JSON valide');
  }
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new HttpError(400, 'invalid_report', 'Le rapport doit être un objet JSON');
  }
  const id = requireId(report.id);
  const kind = KINDS.has(report.kind) ? report.kind : 'error';
  const message = typeof report.message === 'string' ? report.message : '';
  const stacktrace = typeof report.stacktrace === 'string' ? report.stacktrace : '';
  const createdAt = Number.isNaN(Date.parse(report.createdAt))
    ? new Date().toISOString()
    : report.createdAt;
  return { ...report, id, kind, message, stacktrace, createdAt };
}

export class BugReportStore {
  constructor({ dataDir }) {
    this.dataDir = dataDir;
    this.reportsDir = path.join(dataDir, 'bugreports');
    this.indexPath = path.join(this.reportsDir, 'index.jsonl');
    this.tokenPath = path.join(dataDir, 'report.token');
    this.token = null;
    this.index = [];
    this.queue = Promise.resolve();
  }

  async init() {
    await fs.promises.mkdir(this.reportsDir, { recursive: true });
    await this.#ensureToken();
    await fs.promises.appendFile(this.indexPath, '', 'utf8');
    await this.#loadIndex();
    return this;
  }

  async #ensureToken() {
    try {
      const existing = (await fs.promises.readFile(this.tokenPath, 'utf8')).trim();
      if (existing.length >= 32) {
        await fs.promises.chmod(this.tokenPath, 0o600).catch(() => {});
        this.token = existing;
        return;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const token = crypto.randomBytes(32).toString('hex');
    await fs.promises.mkdir(path.dirname(this.tokenPath), { recursive: true });
    await fs.promises.writeFile(this.tokenPath, `${token}\n`, { mode: 0o600 });
    await fs.promises.chmod(this.tokenPath, 0o600).catch(() => {});
    this.token = token;
  }

  async #loadIndex() {
    let raw;
    try {
      raw = await fs.promises.readFile(this.indexPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    const entries = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed.id === 'string') entries.push(parsed);
      } catch {
        // Ligne corrompue : on l'ignore sans bloquer le démarrage.
      }
    }
    this.index = entries;
  }

  verifyKey(provided) {
    if (typeof provided !== 'string' || provided.length === 0) return false;
    const actual = Buffer.from(provided);
    const expected = Buffer.from(this.token ?? '');
    if (expected.length === 0 || actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  }

  withLock(operation) {
    const run = this.queue.then(operation, operation);
    this.queue = run.catch(() => {});
    return run;
  }

  #reportPath(entry) {
    const date = new Date(entry.createdAt);
    const year = String(date.getUTCFullYear());
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    return path.join(this.reportsDir, year, month, `${entry.id}.json`);
  }

  #findEntry(id) {
    for (let cursor = this.index.length - 1; cursor >= 0; cursor -= 1) {
      if (this.index[cursor].id === id) return this.index[cursor];
    }
    return null;
  }

  #isDuplicate(fingerprint, now) {
    const cutoff = now - DUPLICATE_WINDOW_MS;
    for (let cursor = this.index.length - 1; cursor >= 0; cursor -= 1) {
      const entry = this.index[cursor];
      const created = Date.parse(entry.createdAt);
      if (Number.isNaN(created) || created < cutoff) continue;
      if (entry.fingerprint === fingerprint) return true;
    }
    return false;
  }

  async #writeAtomic(target, contents) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(temporary, contents, 'utf8');
    await fs.promises.rename(temporary, target);
  }

  async ingest(req) {
    const report = parseReport(await readBody(req));
    const fingerprint = fingerprintOf(report.kind, report.message, report.stacktrace);
    const now = Date.now();

    return this.withLock(async () => {
      const duplicate = this.#isDuplicate(fingerprint, now);
      const stored = {
        ...report,
        fingerprint,
        receivedAt: new Date(now).toISOString(),
      };
      await this.#writeAtomic(this.#reportPath(stored), `${JSON.stringify(stored, null, 2)}\n`);

      if (!this.#findEntry(stored.id)) {
        const entry = {
          id: stored.id,
          createdAt: stored.createdAt,
          kind: stored.kind,
          message: stored.message.slice(0, 200),
          fingerprint,
        };
        this.index.push(entry);
        await fs.promises.appendFile(this.indexPath, `${JSON.stringify(entry)}\n`, 'utf8');
      }

      return { id: stored.id, fingerprint, duplicate };
    });
  }

  async list(searchParams) {
    const sinceRaw = searchParams.get('since');
    let since = null;
    if (sinceRaw) {
      const parsed = Date.parse(sinceRaw);
      if (Number.isNaN(parsed)) {
        throw new HttpError(400, 'invalid_since', 'Paramètre since invalide (ISO-8601 attendu)');
      }
      since = parsed;
    }
    const parsedLimit = Number.parseInt(searchParams.get('limit'), 10);
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(Math.max(parsedLimit, 1), MAX_LIMIT)
      : DEFAULT_LIMIT;

    const selected = this.index
      .filter((entry) => {
        if (since === null) return true;
        const created = Date.parse(entry.createdAt);
        return !Number.isNaN(created) && created >= since;
      })
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, limit);

    const reports = [];
    for (const entry of selected) {
      try {
        const stored = JSON.parse(await fs.promises.readFile(this.#reportPath(entry), 'utf8'));
        const { stacktrace, ...metadata } = stored;
        reports.push(metadata);
      } catch {
        reports.push(entry);
      }
    }
    return { reports, count: reports.length };
  }

  async detail(id) {
    requireId(id);
    const entry = this.#findEntry(id);
    if (!entry) {
      throw new HttpError(404, 'report_not_found', 'Rapport introuvable');
    }
    try {
      return JSON.parse(await fs.promises.readFile(this.#reportPath(entry), 'utf8'));
    } catch {
      throw new HttpError(404, 'report_not_found', 'Rapport introuvable');
    }
  }
}
