import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './errors.js';
import { parseMultipart } from './multipart.js';

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_FIELD_BYTES = 64 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 4000;
const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const KINDS = new Set(['crash', 'error', 'manual']);
const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

function requireId(value) {
  if (typeof value !== 'string' || !ID_RE.test(value) || value === '.' || value === '..') {
    throw new HttpError(400, 'invalid_report_id', 'Identifiant de rapport invalide');
  }
  return value;
}

function optionalSlug(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !SLUG_RE.test(value)) {
    throw new HttpError(400, 'invalid_app', 'Slug d’application invalide');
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

export function fingerprintOf(kind, message, stacktrace, extra = '') {
  return crypto
    .createHash('sha256')
    .update(`${kind}${message}${firstFrame(stacktrace)}${extra}`)
    .digest('hex');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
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
  const id =
    report.id === undefined || report.id === null || report.id === ''
      ? crypto.randomUUID()
      : requireId(report.id);
  const kind = KINDS.has(report.kind) ? report.kind : 'error';
  const message = typeof report.message === 'string' ? report.message : '';
  const stacktrace = typeof report.stacktrace === 'string' ? report.stacktrace : '';
  const app = optionalSlug(report.app ?? report.slug);
  const createdAt = Number.isNaN(Date.parse(report.createdAt))
    ? new Date().toISOString()
    : new Date(report.createdAt).toISOString();
  return { ...report, id, kind, message, stacktrace, app, createdAt };
}

function imageKindFromFile(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const header = Buffer.alloc(12);
  try {
    fs.readSync(fd, header, 0, 12, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { extension: 'png', mime: 'image/png' };
  }
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { extension: 'jpg', mime: 'image/jpeg' };
  }
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') {
    return { extension: 'webp', mime: 'image/webp' };
  }
  return null;
}

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', resolve);
  });
  return hash.digest('hex');
}

async function moveFile(source, destination) {
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fs.promises.rename(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await fs.promises.copyFile(source, destination);
    await fs.promises.rm(source, { force: true });
  }
}

function parseDevice(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value.slice(0, 500);
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  return null;
}

export class BugReportStore {
  constructor({
    dataDir,
    fixer = null,
    publicUrl = null,
    manualRateLimit = 20,
    requireKeyForManual = undefined,
    logger = console,
  }) {
    this.dataDir = dataDir;
    this.reportsDir = path.join(dataDir, 'bugreports');
    this.indexPath = path.join(this.reportsDir, 'index.jsonl');
    this.tokenPath = path.join(dataDir, 'report.token');
    this.token = null;
    this.index = [];
    this.queue = Promise.resolve();
    this.fixer = fixer;
    this.configuredPublicUrl = publicUrl;
    this.manualRateLimit = manualRateLimit;
    this.requireKeyForManual =
      requireKeyForManual ??
      ['1', 'true', 'yes', 'on'].includes(
        String(process.env.AOE_STORE_REPORT_KEY_REQUIRED ?? '').trim().toLowerCase(),
      );
    this.logger = logger;
    this.rateBuckets = new Map();
  }

  async init() {
    await fs.promises.mkdir(this.reportsDir, { recursive: true });
    await fs.promises.mkdir(path.join(this.dataDir, 'tmp'), { recursive: true });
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

  async #saveIndex() {
    const contents = this.index.length
      ? `${this.index.map((entry) => JSON.stringify(entry)).join('\n')}\n`
      : '';
    await this.#writeAtomic(this.indexPath, contents);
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

  #findDuplicate(fingerprint, now) {
    const cutoff = now - DUPLICATE_WINDOW_MS;
    for (let cursor = this.index.length - 1; cursor >= 0; cursor -= 1) {
      const entry = this.index[cursor];
      const created = Date.parse(entry.receivedAt ?? entry.createdAt);
      if (Number.isNaN(created) || created < cutoff) continue;
      if (entry.fingerprint === fingerprint) return entry;
    }
    return null;
  }

  async #writeAtomic(target, contents) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(temporary, contents, 'utf8');
    await fs.promises.rename(temporary, target);
  }

  #summaryEntry(report) {
    return {
      id: report.id,
      createdAt: report.createdAt,
      receivedAt: report.receivedAt ?? report.createdAt,
      kind: report.kind,
      message: String(report.message ?? '').slice(0, 200),
      app: report.app ?? null,
      appVersion: report.appVersion ?? null,
      fingerprint: report.fingerprint,
      status: report.status ?? 'received',
      agent: report.agent ?? null,
    };
  }

  async #upsertIndex(report) {
    const entry = this.#summaryEntry(report);
    const existing = this.index.findIndex((item) => item.id === report.id);
    if (existing >= 0) this.index[existing] = entry;
    else this.index.push(entry);
    await this.#saveIndex();
  }

  #publicReport(report) {
    const { imageFile, ...publicReport } = report;
    return publicReport;
  }

  #summary(report, extra = {}) {
    return {
      id: report.id,
      fingerprint: report.fingerprint,
      duplicate: false,
      status: report.status ?? 'received',
      imageUrl: report.imageUrl ?? null,
      reportUrl: `/api/bugreports/${encodeURIComponent(report.id)}`,
      agent: report.agent ?? null,
      ...extra,
    };
  }

  async #dispatch(report, context) {
    if (!this.fixer) return { status: 'disabled' };
    try {
      const agent = await this.fixer.fix(report, context);
      if (!agent || typeof agent !== 'object') {
        return { status: 'failed', error: 'Réponse vide du service de correction' };
      }
      return agent;
    } catch (error) {
      this.logger.error?.(
        `[store] déclenchement de l’agent de correction impossible : ${error.message}`,
      );
      return { status: 'failed', error: error.message || 'Erreur inconnue' };
    }
  }

  async #processReport(report, context) {
    return this.withLock(async () => {
      const now = Date.now();
      const duplicateEntry = this.#findDuplicate(report.fingerprint, now);
      const existingById = this.#findEntry(report.id);
      if (existingById && existingById.fingerprint !== report.fingerprint) {
        throw new HttpError(409, 'report_exists', `Un rapport existe déjà avec l’identifiant ${report.id}`);
      }

      if (duplicateEntry && existingById && existingById.id === report.id) {
        let existingReport = null;
        try {
          existingReport = JSON.parse(await fs.promises.readFile(this.#reportPath(existingById), 'utf8'));
        } catch {
          existingReport = existingById;
        }
        return this.#summary(existingReport, {
          duplicate: true,
          existingId: existingById.id,
        });
      }

      if (duplicateEntry) {
        const stored = {
          ...report,
          receivedAt: new Date(now).toISOString(),
          status: 'duplicate',
          agent: { status: 'duplicate', existingReportId: duplicateEntry.id },
        };
        await this.#writeAtomic(this.#reportPath(stored), `${JSON.stringify(stored, null, 2)}\n`);
        await this.#upsertIndex(stored);
        return this.#summary(stored, {
          duplicate: true,
          existingId: duplicateEntry.id,
        });
      }

      const stored = {
        ...report,
        receivedAt: new Date(now).toISOString(),
        status: 'received',
        agent: this.fixer ? { status: 'starting' } : { status: 'disabled' },
      };
      await this.#writeAtomic(this.#reportPath(stored), `${JSON.stringify(stored, null, 2)}\n`);
      await this.#upsertIndex(stored);

      if (this.fixer) {
        const agent = await this.#dispatch(stored, context);
        stored.agent = agent;
        stored.status =
          agent.status === 'started'
            ? 'agent_started'
            : agent.status === 'disabled'
              ? 'received'
              : 'agent_failed';
        await this.#writeAtomic(this.#reportPath(stored), `${JSON.stringify(stored, null, 2)}\n`);
        await this.#upsertIndex(stored);
      }
      return this.#summary(stored);
    });
  }

  async ingest(req, context = {}) {
    const report = parseReport(await readBody(req));
    const extra = report.app ? `|${report.app}` : '';
    report.fingerprint = fingerprintOf(report.kind, report.message, report.stacktrace, extra);
    return this.#processReport(report, context);
  }

  #allowManualReport(ip) {
    const now = Date.now();
    const windowMs = 60 * 60 * 1000;
    const bucket = (this.rateBuckets.get(ip) ?? []).filter((timestamp) => now - timestamp < windowMs);
    if (bucket.length >= this.manualRateLimit) {
      this.rateBuckets.set(ip, bucket);
      return false;
    }
    bucket.push(now);
    this.rateBuckets.set(ip, bucket);
    if (this.rateBuckets.size > 500) {
      for (const [key, timestamps] of this.rateBuckets) {
        if (!timestamps.some((timestamp) => now - timestamp < windowMs)) this.rateBuckets.delete(key);
      }
    }
    return true;
  }

  async ingestManual(req, context = {}) {
    const ip = req.socket?.remoteAddress ?? 'unknown';
    if (!this.#allowManualReport(ip)) {
      throw new HttpError(
        429,
        'rate_limited',
        'Trop de signalements envoyés depuis cette adresse. Réessayez dans une heure.',
      );
    }

    const tempDir = await fs.promises.mkdtemp(path.join(this.dataDir, 'tmp', 'report-'));
    let movedImageDir = null;
    try {
      const { fields, files } = await parseMultipart(req, {
        uploadDir: tempDir,
        maxFileSize: MAX_IMAGE_BYTES,
        maxFieldSize: MAX_FIELD_BYTES,
        maxFiles: 4,
        maxBodySize: MAX_IMAGE_BYTES + 2 * 1024 * 1024,
      });

      if (fields.meta === undefined || typeof fields.meta !== 'string') {
        throw new HttpError(400, 'missing_meta', 'Champ multipart « meta » manquant');
      }
      let meta;
      try {
        meta = JSON.parse(fields.meta);
      } catch {
        throw new HttpError(400, 'invalid_meta', 'Le champ meta n’est pas un JSON valide');
      }
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        throw new HttpError(400, 'invalid_meta', 'Le champ meta doit être un objet JSON');
      }

      const message = String(meta.message ?? meta.text ?? '').trim();
      if (!message) {
        throw new HttpError(400, 'validation_error', 'Le texte du signalement est obligatoire');
      }
      if (message.length > MAX_MESSAGE_LENGTH) {
        throw new HttpError(
          400,
          'validation_error',
          `Le texte est trop long (maximum ${MAX_MESSAGE_LENGTH} caractères)`,
        );
      }
      const app = optionalSlug(meta.app ?? meta.slug) ?? 'aoe-store';
      const appVersion =
        meta.appVersion === undefined || meta.appVersion === null
          ? null
          : String(meta.appVersion).trim().slice(0, 64) || null;
      const versionCodeNumber = Number(meta.versionCode);
      const versionCode =
        Number.isInteger(versionCodeNumber) && versionCodeNumber > 0 ? versionCodeNumber : null;
      const kind = KINDS.has(meta.kind) ? meta.kind : 'manual';
      const device = parseDevice(meta.device);
      const createdAt =
        meta.createdAt && !Number.isNaN(Date.parse(meta.createdAt))
          ? new Date(meta.createdAt).toISOString()
          : new Date().toISOString();

      const id = meta.id ? requireId(meta.id) : crypto.randomUUID();
      if (this.#findEntry(id)) {
        throw new HttpError(409, 'report_exists', `Un rapport existe déjà avec l’identifiant ${id}`);
      }

      const imageFilePart = files.find(
        (file) => file.field === 'image' || file.field === 'screenshot',
      );
      if (!imageFilePart) {
        throw new HttpError(400, 'missing_image', 'Une image du problème est obligatoire');
      }
      const imageKind = imageKindFromFile(imageFilePart.path);
      if (!imageKind) {
        throw new HttpError(
          400,
          'invalid_image',
          'L’image doit être au format PNG, JPEG ou WebP',
        );
      }
      const imageSha256 = await hashFile(imageFilePart.path);
      const date = new Date(createdAt);
      const year = String(date.getUTCFullYear());
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const relativeImage = `${year}/${month}/${id}/image.${imageKind.extension}`;
      const destination = path.join(this.reportsDir, relativeImage);
      await moveFile(imageFilePart.path, destination);
      movedImageDir = path.dirname(destination);

      const report = {
        id,
        kind,
        message,
        app,
        appVersion,
        versionCode,
        device,
        createdAt,
        imageUrl: `/api/bugreports/${encodeURIComponent(id)}/image`,
        imageFile: relativeImage,
        imageMime: imageKind.mime,
        imageSize: imageFilePart.size,
        imageSha256,
      };
      report.fingerprint = fingerprintOf(kind, message, '', `${app}|${imageSha256}`);
      const result = await this.#processReport(report, context);
      movedImageDir = null;
      return result;
    } catch (error) {
      if (movedImageDir) {
        await fs.promises.rm(movedImageDir, { recursive: true, force: true }).catch(() => {});
      }
      throw error;
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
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
        const { stacktrace, imageFile, ...metadata } = stored;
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
      const stored = JSON.parse(await fs.promises.readFile(this.#reportPath(entry), 'utf8'));
      return this.#publicReport(stored);
    } catch {
      throw new HttpError(404, 'report_not_found', 'Rapport introuvable');
    }
  }

  async getImage(id) {
    requireId(id);
    const entry = this.#findEntry(id);
    if (!entry) throw new HttpError(404, 'report_not_found', 'Rapport introuvable');
    let stored;
    try {
      stored = JSON.parse(await fs.promises.readFile(this.#reportPath(entry), 'utf8'));
    } catch {
      throw new HttpError(404, 'report_not_found', 'Rapport introuvable');
    }
    if (!stored.imageFile) {
      throw new HttpError(404, 'image_not_found', 'Aucune image pour ce rapport');
    }
    const root = path.resolve(this.reportsDir);
    const absolutePath = path.resolve(root, stored.imageFile);
    if (absolutePath !== root && !absolutePath.startsWith(`${root}${path.sep}`)) {
      throw new HttpError(404, 'image_not_found', 'Image introuvable');
    }
    let stat;
    try {
      stat = await fs.promises.stat(absolutePath);
    } catch {
      throw new HttpError(404, 'image_not_found', 'Image introuvable');
    }
    if (!stat.isFile()) throw new HttpError(404, 'image_not_found', 'Image introuvable');
    return {
      absolutePath,
      size: stat.size,
      contentType: stored.imageMime ?? 'application/octet-stream',
    };
  }
}
