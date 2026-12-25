import fs from 'node:fs';
import path from 'node:path';

const DATA_ROOT = path.resolve(process.env.VAHANKAVACH_DATA_DIR || './data');

export const PATHS = {
  root: DATA_ROOT,
  videos: path.join(DATA_ROOT, 'videos'),
  frames: path.join(DATA_ROOT, 'frames'),
  reports: path.join(DATA_ROOT, 'reports'),
  db: path.join(DATA_ROOT, 'vahankavach.sqlite'),
};

export const MAX_UPLOAD_MB = Math.max(5, Math.min(500, Number(process.env.MAX_UPLOAD_MB || 150)));
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
export const MAX_SAMPLE_FRAMES = Math.max(4, Math.min(30, Math.round(Number(process.env.MAX_SAMPLE_FRAMES || 20))));

export const ALLOWED_EXTENSIONS = new Set(['.mp4', '.avi', '.mov', '.m4v', '.webm', '.mkv']);
export const ALLOWED_MIME_TYPES = new Set([
  'video/mp4',
  'video/x-m4v',
  'video/x-msvideo',
  'video/avi',
  'video/quicktime',
  'video/x-quicktime',
  'video/webm',
  'video/x-matroska',
  'video/mpeg',
  'video/3gpp',
  'application/octet-stream', // fallback when browser omits mime; validated via ffprobe
]);

export function isAllowedMimeType(rawMime?: string): boolean {
  if (!rawMime) return true;
  const base = rawMime.split(';')[0].trim().toLowerCase();
  if (!base) return true;
  if (ALLOWED_MIME_TYPES.has(base)) return true;
  return base.startsWith('video/');
}

export function ensureStorageDirs(): void {
  for (const dir of [PATHS.root, PATHS.videos, PATHS.frames, PATHS.reports]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}

/**
 * Safely resolves a relative filename within a base directory and prevents path traversal.
 */
export function resolveConfinedPath(baseDir: string, relativeName: string): string {
  const normalizedBase = path.resolve(baseDir);
  const candidate = path.resolve(normalizedBase, path.basename(relativeName));
  if (!candidate.startsWith(normalizedBase + path.sep)) {
    throw new Error('Invalid file path');
  }
  return candidate;
}

export function resolveSafeNestedPath(baseDir: string, ...parts: string[]): string {
  const normalizedBase = path.resolve(baseDir);
  const cleanParts = parts.map((p) => p.replace(/[^a-zA-Z0-9._-]/g, ''));
  if (cleanParts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error('Invalid path segment');
  }
  const candidate = path.resolve(normalizedBase, ...cleanParts);
  if (!candidate.startsWith(normalizedBase + path.sep)) {
    throw new Error('Invalid file path');
  }
  return candidate;
}
