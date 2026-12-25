import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATHS, ensureStorageDirs, resolveConfinedPath } from '../config.ts';
import { getDb } from '../database/db.ts';
import { PRE_ANALYZED_SEED } from '../database/preAnalyzedSeed.ts';
import { extractFrameJpeg, probeVideo } from '../vision/media.ts';

export interface DefaultVideoAsset {
  sourceFilename: string;
  originalName: string;
  displayLabel: string;
  cameraMode: 'roadside' | 'in_vehicle';
  cameraView: 'junction_cctv' | 'highway_cctv' | 'road_surveillance' | 'dashcam_front';
  recommendedFrames: number;
}

export const DEFAULT_VIDEO_ASSETS: DefaultVideoAsset[] = [
  {
    sourceFilename: 'ua_detrac_48bedf6f.mp4',
    originalName: 'ua_detrac_48bedf6f.mp4',
    displayLabel: '4-Way Urban Junction CCTV',
    cameraMode: 'roadside',
    cameraView: 'junction_cctv',
    recommendedFrames: 6,
  },
  {
    sourceFilename:
      'SaveInta.com_AQPl4xqMkJcwmu_KkKFQC6CrnxJrWu5_e0yJTKEaibm2IwGSIa_hCsR9PVWaiDW9gyTBC5cHho-lBkdVzhlYMS7r_lWNHB4VoTZ0wb7uueALhg_5fd7c58a.mp4',
    originalName: 'scooter_accident_cctv.mp4',
    displayLabel: 'Roadside CCTV — Scooter Crash & Rescue',
    cameraMode: 'roadside',
    cameraView: 'road_surveillance',
    recommendedFrames: 12,
  },
  {
    sourceFilename: 'WhatsApp_Video_2026-12-25_at_6.44.04_PM_9495c50d.mp4',
    originalName: 'junction_two_wheeler_crash.mp4',
    displayLabel: 'T-Junction — Two-Wheeler Crash & Rescue',
    cameraMode: 'roadside',
    cameraView: 'junction_cctv',
    recommendedFrames: 14,
  },
  {
    sourceFilename: 'WhatsApp_Video_2026-12-25_at_6.43.57_PM_95f2adc6.mp4',
    originalName: 'motorcycle_pov_crash.mp4',
    displayLabel: 'Motorcycle POV Dashcam — Collision & Rescue',
    cameraMode: 'in_vehicle',
    cameraView: 'dashcam_front',
    recommendedFrames: 16,
  },
];

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSET_SEARCH_DIRS = [
  path.resolve(process.cwd(), 'public', 'assets', 'aistudio'),
  path.resolve(process.cwd(), 'dist', 'assets', 'aistudio'),
  path.resolve(MODULE_DIR, 'assets', 'aistudio'),
  path.resolve(MODULE_DIR, '..', 'public', 'assets', 'aistudio'),
  path.resolve(MODULE_DIR, '..', '..', 'public', 'assets', 'aistudio'),
];

const FRAME_SEARCH_DIRS = [
  path.resolve(process.cwd(), 'public', 'assets', 'frames'),
  path.resolve(process.cwd(), 'dist', 'assets', 'frames'),
  path.resolve(MODULE_DIR, 'assets', 'frames'),
  path.resolve(MODULE_DIR, '..', 'public', 'assets', 'frames'),
  path.resolve(MODULE_DIR, '..', '..', 'public', 'assets', 'frames'),
];

function findExistingFile(dirs: string[], filename: string): string | null {
  const safeName = path.basename(filename);
  for (const dir of dirs) {
    const candidate = path.join(dir, safeName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** Resolves a bundled default MP4 source file from public/ or dist/ when data/videos/ is empty. */
export function resolveBundledVideoPath(originalName: string): string | null {
  const asset = DEFAULT_VIDEO_ASSETS.find((a) => a.originalName === originalName);
  if (!asset) return null;
  return findExistingFile(ASSET_SEARCH_DIRS, asset.sourceFilename);
}

/** Resolves a bundled frame/thumbnail JPG from public/ or dist/ when data/frames/ is empty. */
export function resolveBundledFramePath(filename: string): string | null {
  return findExistingFile(FRAME_SEARCH_DIRS, filename);
}

/**
 * Idempotently copies bundled MP4s/frames and seeds all 3 complete pre-analyzed real
 * sessions into SQLite when running on a fresh deployment or clone with no database file.
 * Never overwrites existing user records or reviews.
 */
export function seedPreAnalyzedSessions(): {
  videosCopied: number;
  framesCopied: number;
  sessionsSeeded: number;
} {
  ensureStorageDirs();
  const db = getDb();
  let videosCopied = 0;
  let framesCopied = 0;
  let sessionsSeeded = 0;

  // 1. Copy bundled MP4s to the exact stored_name referenced by the seed snapshot
  for (const v of PRE_ANALYZED_SEED.video_files) {
    const origName = String(v.original_name);
    const storedName = String(v.stored_name);
    const destPath = resolveConfinedPath(PATHS.videos, storedName);
    if (!fs.existsSync(destPath)) {
      const srcPath = resolveBundledVideoPath(origName);
      if (srcPath) {
        try {
          fs.copyFileSync(srcPath, destPath);
          videosCopied++;
        } catch {
          // streaming endpoint still falls back directly to public/assets/aistudio
        }
      }
    }
  }

  // 2. Copy bundled thumbnails & extracted evidence frames if missing in data/frames
  for (const dir of FRAME_SEARCH_DIRS) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!/^[a-zA-Z0-9._-]+\.jpg$/i.test(file)) continue;
      const dest = path.join(PATHS.frames, file);
      if (!fs.existsSync(dest)) {
        try {
          fs.copyFileSync(path.join(dir, file), dest);
          framesCopied++;
        } catch {
          // media endpoint still falls back directly to public/assets/frames
        }
      }
    }
    break;
  }

  // 3. Seed SQLite rows ONLY for sessions not already present (preserves existing data & reviews)
  const existingSessionIds = new Set(
    (
      db.prepare('SELECT id FROM analysis_sessions').all() as Array<{ id: string }>
    ).map((r) => r.id)
  );
  const missingSessionIds = new Set(
    PRE_ANALYZED_SEED.analysis_sessions
      .map((s) => String(s.id))
      .filter((id) => !existingSessionIds.has(id))
  );

  if (missingSessionIds.size === 0) {
    return { videosCopied, framesCopied, sessionsSeeded: 0 };
  }

  const insertRow = (table: string, row: Record<string, unknown>, ignoreDup = true) => {
    const cols = Object.keys(row);
    const placeholders = cols.map(() => '?').join(', ');
    const sql = `INSERT ${ignoreDup ? 'OR IGNORE ' : ''}INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`;
    db.prepare(sql).run(...(cols.map((c) => row[c] ?? null) as Array<string | number | null>));
  };

  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const row of PRE_ANALYZED_SEED.video_files) {
      insertRow('video_files', row, true);
    }
    for (const row of PRE_ANALYZED_SEED.camera_configs) {
      insertRow('camera_configs', row, true);
    }
    for (const row of PRE_ANALYZED_SEED.analysis_sessions) {
      const sid = String(row.id);
      if (!missingSessionIds.has(sid)) continue;
      insertRow('analysis_sessions', row, true);
      sessionsSeeded++;
    }
    for (const row of PRE_ANALYZED_SEED.tracks) {
      if (!missingSessionIds.has(String(row.session_id))) continue;
      insertRow('tracks', row, true);
    }
    for (const row of PRE_ANALYZED_SEED.detections) {
      if (!missingSessionIds.has(String(row.session_id))) continue;
      insertRow('detections', row, false);
    }
    for (const row of PRE_ANALYZED_SEED.risk_events) {
      if (!missingSessionIds.has(String(row.session_id))) continue;
      insertRow('risk_events', row, true);
    }
    for (const row of PRE_ANALYZED_SEED.incidents) {
      if (!missingSessionIds.has(String(row.session_id))) continue;
      insertRow('incidents', row, true);
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  } catch {
    // non-fatal
  }

  return { videosCopied, framesCopied, sessionsSeeded };
}

/**
 * Idempotently imports bundled default MP4 assets into local server storage & SQLite
 * so all sample videos work offline on the server without browser upload.
 */
export async function seedDefaultVideos(): Promise<{ imported: number; skipped: number; errors: string[] }> {
  ensureStorageDirs();
  const db = getDb();
  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const asset of DEFAULT_VIDEO_ASSETS) {
    const srcPath = findExistingFile(ASSET_SEARCH_DIRS, asset.sourceFilename);
    if (!srcPath) {
      skipped += 1;
      continue;
    }

    const existing = db
      .prepare('SELECT id, stored_name FROM video_files WHERE original_name = ? LIMIT 1')
      .get(asset.originalName) as { id?: string; stored_name?: string } | undefined;

    if (existing?.id && existing.stored_name) {
      const existingPath = resolveConfinedPath(PATHS.videos, existing.stored_name);
      if (fs.existsSync(existingPath)) {
        skipped += 1;
        continue;
      }
      fs.copyFileSync(srcPath, existingPath);
      imported += 1;
      continue;
    }

    try {
      const storedName = `default_${crypto.createHash('sha1').update(asset.originalName).digest('hex').slice(0, 12)}.mp4`;
      const destPath = resolveConfinedPath(PATHS.videos, storedName);
      if (!fs.existsSync(destPath)) {
        fs.copyFileSync(srcPath, destPath);
      }
      const stat = fs.statSync(destPath);
      const meta = await probeVideo(destPath);
      const videoId = `vid_${crypto.createHash('sha1').update(asset.originalName).digest('hex').slice(0, 12)}`;

      let thumbFile: string | null = null;
      const bundledThumb = resolveBundledFramePath(`${videoId}_thumb.jpg`);
      if (bundledThumb) {
        const destThumb = path.join(PATHS.frames, `${videoId}_thumb.jpg`);
        if (!fs.existsSync(destThumb)) fs.copyFileSync(bundledThumb, destThumb);
        thumbFile = `${videoId}_thumb.jpg`;
      } else {
        try {
          const ts = Math.min(1.0, meta.durationSec * 0.2);
          thumbFile = await extractFrameJpeg(destPath, ts, `${videoId}_thumb.jpg`, 800);
        } catch {
          thumbFile = null;
        }
      }

      db.prepare(
        `INSERT OR IGNORE INTO video_files
         (id, original_name, stored_name, mime_type, size_bytes, duration_sec, width, height, fps, codec, thumbnail_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        videoId,
        asset.originalName,
        storedName,
        'video/mp4',
        stat.size,
        meta.durationSec,
        meta.width,
        meta.height,
        meta.fps,
        meta.codec,
        thumbFile,
        new Date().toISOString()
      );
      imported += 1;
    } catch (err: unknown) {
      errors.push(`${asset.originalName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  } catch {
    // non-fatal
  }

  return { imported, skipped, errors };
}
