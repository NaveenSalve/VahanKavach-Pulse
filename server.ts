import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { ensureStorageDirs } from './server/config.ts';
import { getDb } from './server/database/db.ts';
import { recoverStaleSosCountdowns } from './server/incidents/sosSimulator.ts';
import { apiRouter } from './server/api/router.ts';
import { wsHub } from './server/services/wsHub.ts';
import { seedDefaultVideos, seedPreAnalyzedSessions } from './server/services/defaultLibrary.ts';

dotenv.config();

async function bootstrap() {
  ensureStorageDirs();
  getDb(); // Initialize SQLite schema & migrations immediately on boot
  const preSeed = seedPreAnalyzedSessions();
  if (preSeed.sessionsSeeded > 0 || preSeed.videosCopied > 0 || preSeed.framesCopied > 0) {
    console.log(
      `Seeded pre-analyzed library (sessions=${preSeed.sessionsSeeded}, videos=${preSeed.videosCopied}, frames=${preSeed.framesCopied}).`
    );
  }
  const recovered = recoverStaleSosCountdowns();
  if (recovered.recoveredIds.length > 0) {
    console.log(
      `Recovered ${recovered.recoveredIds.length} stale SOS countdown(s) (${recovered.recoveredExpired} expired, ${recovered.recoveredInterrupted} interrupted).`
    );
  }
  seedDefaultVideos()
    .then((r) => {
      if (r.imported > 0) console.log(`Seeded ${r.imported} default offline video(s).`);
      if (r.errors.length > 0) console.warn('Default video seed warnings:', r.errors);
    })
    .catch((err) => console.warn('Default video seed failed:', err));

  const app = express();
  app.use(express.json({ limit: '4mb' }));

  // Mount API routes
  app.use('/api', apiRouter);

  // Explicit 404 for unknown API paths so SPA fallback never hides API errors
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  const server = http.createServer(app);
  wsHub.attach(server);

  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  server.listen(port, '0.0.0.0', () => {
    console.log(`VahanKavach-Pulse server listening on http://localhost:${port}`);
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start VahanKavach-Pulse server:', err);
  process.exit(1);
});
