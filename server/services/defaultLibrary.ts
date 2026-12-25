import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ensureStorageDirs, resolveConfinedPath } from '../config.ts';
import { getDb } from '../database/db.ts';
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

const ASSETS_DIR = path.resolve(process.cwd(), 'public', 'assets', 'aistudio');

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
    const srcPath = path.join(ASSETS_DIR, asset.sourceFilename);
    if (!fs.existsSync(srcPath)) {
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
      // Re-copy missing file on disk without losing foreign-key references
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
      try {
        const ts = Math.min(1.0, meta.durationSec * 0.2);
        thumbFile = await extractFrameJpeg(destPath, ts, `${videoId}_thumb.jpg`, 800);
      } catch {
        thumbFile = null;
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
