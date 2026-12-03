import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeModelRoute } from '@local/dsh-better-shared/model-router';

const GLOBAL_DIR_DEFAULT = path.join(os.homedir(), '.dsh', 'agent-toolkit');
const writeQueuesByPath = new Map();
const settingsStatCache = new Map();

function normalizePathKey(filePath) {
  const resolved = path.resolve(String(filePath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function enqueuePathWrite(filePath, task) {
  const key = normalizePathKey(filePath);
  const prev = writeQueuesByPath.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.then(() => undefined, () => undefined);
  writeQueuesByPath.set(key, settled);
  settled.finally(() => {
    if (writeQueuesByPath.get(key) === settled) writeQueuesByPath.delete(key);
  });
  return next;
}

async function writeAtomicJson(filePath, value) {
  return enqueuePathWrite(filePath, async () => {
    await mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const content = `${JSON.stringify(value, null, 2)}\n`;
    const backoffs = [25, 60];
    try {
      await writeFile(tmpPath, content, 'utf8');
      let renamed = false;
      for (let attempt = 0; attempt <= backoffs.length; attempt += 1) {
        try {
          await rename(tmpPath, filePath);
          renamed = true;
          break;
        } catch (err) {
          const retryable = err && (err.code === 'EPERM' || err.code === 'EACCES');
          if (!retryable || attempt >= backoffs.length) break;
          await new Promise(resolve => setTimeout(resolve, backoffs[attempt]));
        }
      }
      if (!renamed) {
        await writeFile(filePath, content, 'utf8');
      }
    } finally {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
    settingsStatCache.delete(normalizePathKey(filePath));
  });
}

export function normalizeToolkitSettings(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    version: 1,
    reviewModel: normalizeModelRoute(input.reviewModel),
    memoryModel: normalizeModelRoute(input.memoryModel),
  };
}

export async function readToolkitSettings({ globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const filePath = path.join(globalDir || GLOBAL_DIR_DEFAULT, 'settings.json');
  const key = normalizePathKey(filePath);
  try {
    const info = await stat(filePath);
    const cached = settingsStatCache.get(key);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.value;
    }
    const raw = await readFile(filePath, 'utf8');
    const normalized = normalizeToolkitSettings(JSON.parse(raw));
    settingsStatCache.set(key, { mtimeMs: info.mtimeMs, size: info.size, value: normalized });
    return normalized;
  } catch {
    settingsStatCache.delete(key);
    return normalizeToolkitSettings({});
  }
}

export async function saveToolkitSettings(patch = {}, { globalDir = GLOBAL_DIR_DEFAULT } = {}) {
  const effectiveDir = globalDir || GLOBAL_DIR_DEFAULT;
  const filePath = path.join(effectiveDir, 'settings.json');
  const current = await readToolkitSettings({ globalDir: effectiveDir });
  const merged = normalizeToolkitSettings({
    ...current,
    ...(Object.prototype.hasOwnProperty.call(patch, 'reviewModel') ? { reviewModel: patch.reviewModel } : {}),
    ...(Object.prototype.hasOwnProperty.call(patch, 'memoryModel') ? { memoryModel: patch.memoryModel } : {}),
  });
  await writeAtomicJson(filePath, merged);
  return merged;
}
