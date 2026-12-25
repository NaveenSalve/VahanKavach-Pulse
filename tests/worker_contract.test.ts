import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  checkLocalWorkerHealth,
  detectFrameViaLocalWorker,
  getLocalCvWorkerUrl,
  LocalCvError,
} from '../server/vision/localDetectorClient.ts';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error('     ', err instanceof Error ? err.message : err);
  }
}

// Create a real extracted JPEG fixture for payload contract tests (no real DB writes)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-worker-contract-'));
const sampleFrame = path.resolve(process.cwd(), 'data', 'frames', 'vid_3cd301ad62d2_thumb.jpg');
const testFramePath = fs.existsSync(sampleFrame)
  ? sampleFrame
  : (() => {
      const p = path.join(tmpDir, 'tiny.jpg');
      // Minimal valid JPEG SOI/EOI stub for contract test when thumb is absent
      fs.writeFileSync(p, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]));
      return p;
    })();

type WorkerMode = 'starting' | 'ready' | 'degraded' | 'malformed' | 'slow';
let mode: WorkerMode = 'starting';
let lastDetectRequest: Record<string, unknown> | null = null;

const mockServer = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    if (mode === 'malformed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not-json');
      return;
    }
    if (mode === 'slow') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'ready', ready: true }));
      }, 1500);
      return;
    }
    const payload =
      mode === 'starting'
        ? {
            ok: true,
            status: 'starting',
            ready: false,
            model: 'PekingU/rtdetr_r18vd_coco_o365',
            model_license: 'Apache-2.0',
            tracker: 'ByteTrack (MIT)',
            tracker_license: 'MIT',
            device: 'cpu',
            cuda_available: false,
            precision: 'fp32',
            error: null,
            warnings: [],
          }
        : mode === 'degraded'
        ? {
            ok: true,
            status: 'degraded',
            ready: false,
            model: 'PekingU/rtdetr_r18vd_coco_o365',
            device: 'unavailable',
            cuda_available: false,
            precision: 'unknown',
            error: 'Missing torch/transformers dependency',
            warnings: ['Attempt failed on cuda:0 (fp16)'],
          }
        : {
            ok: true,
            status: 'ready',
            ready: true,
            model: 'PekingU/rtdetr_r18vd_coco_o365',
            model_license: 'Apache-2.0',
            tracker: 'ByteTrack (MIT)',
            tracker_license: 'MIT',
            device: 'cuda:0',
            cuda_available: true,
            precision: 'fp16',
            gpu_name: 'Mock Test Harness (Contract Only)',
            gpu_memory_mb: 4096,
            model_load_time_ms: 1234.5,
            inference_count: 1,
            warnings: [],
            error: null,
          };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
    return;
  }

  if (req.method === 'POST' && req.url === '/detect') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      try {
        lastDetectRequest = JSON.parse(body) as Record<string, unknown>;
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Invalid JSON' }));
        return;
      }
      if (mode === 'degraded' || mode === 'starting') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: `Worker not ready (status=${mode})` }));
        return;
      }
      if (mode === 'malformed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('invalid-json');
        return;
      }
      if (mode === 'slow') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detections: [] }));
        }, 2000);
        return;
      }
      // Return all 6 allowed classes + 1 disallowed class to verify allowlist filtering
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          detections: [
            { object_class: 'car', confidence: 0.91, bbox: { ymin: 0.2, xmin: 0.1, ymax: 0.5, xmax: 0.4 }, label: 'car (RT-DETR)' },
            { object_class: 'motorcycle', confidence: 0.84, bbox: { ymin: 0.3, xmin: 0.45, ymax: 0.55, xmax: 0.6 }, label: 'motorcycle (RT-DETR)' },
            { object_class: 'bus', confidence: 0.77, bbox: { ymin: 0.1, xmin: 0.6, ymax: 0.6, xmax: 0.9 }, label: 'bus (RT-DETR)' },
            { object_class: 'truck', confidence: 0.68, bbox: { ymin: 0.15, xmin: 0.05, ymax: 0.45, xmax: 0.25 }, label: 'truck (RT-DETR)' },
            { object_class: 'bicycle', confidence: 0.55, bbox: { ymin: 0.4, xmin: 0.5, ymax: 0.65, xmax: 0.58 }, label: 'bicycle (RT-DETR)' },
            { object_class: 'person', confidence: 0.72, bbox: { ymin: 0.45, xmin: 0.7, ymax: 0.75, xmax: 0.78 }, label: 'person (RT-DETR)' },
            { object_class: 'dog', confidence: 0.99, bbox: { ymin: 0.5, xmin: 0.5, ymax: 0.6, xmax: 0.6 }, label: 'ignored' },
            { object_class: 'car', confidence: 0.06, bbox: { ymin: 0.2, xmin: 0.2, ymax: 0.4, xmax: 0.4 }, label: 'below thresh' },
          ],
          latency_ms: 42.3,
          model_version: 'PekingU/rtdetr_r18vd_coco_o365',
          device: 'cuda:0',
          precision: 'fp16',
          width: 960,
          height: 540,
        })
      );
    });
    return;
  }

  res.writeHead(404).end();
});

const prevUrl = process.env.CV_WORKER_URL;

try {
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address();
  assert.ok(addr && typeof addr !== 'string');
  const mockUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Non-loopback URL blocked
  await test('Blocks non-loopback CV_WORKER_URL strictly', () => {
    process.env.CV_WORKER_URL = 'http://192.168.1.50:8765';
    assert.throws(() => getLocalCvWorkerUrl(), (err: unknown) => {
      return err instanceof LocalCvError && err.category === 'invalid_url';
    });
  });

  // 2. Worker unavailable -> recovery lifecycle
  await test('Reports unavailable when port is closed and transitions through starting -> degraded -> ready', async () => {
    process.env.CV_WORKER_URL = 'http://127.0.0.1:59998';
    const down = await checkLocalWorkerHealth(400);
    assert.equal(down.available, false);
    assert.equal(down.status, 'unavailable');
    assert.ok(down.error?.includes('unreachable'));

    process.env.CV_WORKER_URL = mockUrl;

    mode = 'starting';
    const starting = await checkLocalWorkerHealth(800);
    assert.equal(starting.available, false);
    assert.equal(starting.status, 'starting');

    mode = 'degraded';
    const degraded = await checkLocalWorkerHealth(800);
    assert.equal(degraded.available, false);
    assert.equal(degraded.status, 'degraded');
    assert.equal(degraded.error, 'Missing torch/transformers dependency');
    assert.deepEqual(degraded.warnings, ['Attempt failed on cuda:0 (fp16)']);

    mode = 'ready';
    const ready = await checkLocalWorkerHealth(800);
    assert.equal(ready.available, true);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.cudaAvailable, true);
    assert.equal(ready.device, 'cuda:0');
    assert.equal(ready.precision, 'fp16');
    assert.equal(ready.modelLoadTimeMs, 1234.5);
  });

  // 3. Request/Response contract across all 6 supported classes
  await test('Node.js-to-Python /detect payload contract validates 6 classes and filters disallowed/low-conf boxes', async () => {
    process.env.CV_WORKER_URL = mockUrl;
    mode = 'ready';
    const res = await detectFrameViaLocalWorker(testFramePath, { lowConfidenceThreshold: 0.15, timeoutMs: 3000 });
    assert.ok(lastDetectRequest);
    assert.equal(typeof lastDetectRequest.image_base64, 'string');
    assert.ok((lastDetectRequest.image_base64 as string).length > 10);
    assert.equal(lastDetectRequest.confidence_threshold, 0.15);

    const classes = res.detections.map((d) => d.objectClass).sort();
    assert.deepEqual(classes, ['bicycle', 'bus', 'car', 'motorcycle', 'person', 'truck']);
    assert.equal(res.inferenceLatencyMs, 42.3);
    assert.equal(res.modelVersion, 'PekingU/rtdetr_r18vd_coco_o365');
    assert.equal(res.device, 'cuda:0');
    assert.equal(res.precision, 'fp16');
    assert.equal(res.width, 960);
    assert.equal(res.height, 540);
  });

  // 4. HTTP 503 detail propagation, malformed JSON, and timeout classification
  await test('Classifies 503 detail, malformed JSON, and timeout errors accurately', async () => {
    process.env.CV_WORKER_URL = mockUrl;

    mode = 'degraded';
    await assert.rejects(
      () => detectFrameViaLocalWorker(testFramePath, { timeoutMs: 2000 }),
      (err: unknown) => err instanceof LocalCvError && err.category === 'model_not_loaded' && err.message.includes('status=degraded')
    );

    mode = 'malformed';
    const badHealth = await checkLocalWorkerHealth(800);
    assert.equal(badHealth.status, 'degraded');
    await assert.rejects(
      () => detectFrameViaLocalWorker(testFramePath, { timeoutMs: 2000 }),
      (err: unknown) => err instanceof LocalCvError && err.category === 'invalid_response'
    );

    mode = 'slow';
    await assert.rejects(
      () => detectFrameViaLocalWorker(testFramePath, { timeoutMs: 1000 }),
      (err: unknown) => err instanceof LocalCvError && err.category === 'timeout'
    );
  });

  // 5. Real Python duplicate-worker port-conflict & degraded state check (no PyTorch required)
  await test('Python worker enforces duplicate-process port guard and reports degraded state when ML deps are absent', () => {
    const out = execFileSync(
      'python3',
      [
        '-c',
        `
import json, pathlib, socket, sys, tempfile
sys.path.insert(0, 'cv_worker')
import worker

# 1. Duplicate port conflict check using live bound socket
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.bind(('127.0.0.1', 0))
sock.listen(1)
port = sock.getsockname()[1]
assert worker.is_port_in_use('127.0.0.1', port) is True
blocked = False
try:
    worker.acquire_instance_lock('127.0.0.1', port, pathlib.Path(tempfile.gettempdir()) / f'vk_test_{port}.pid')
except RuntimeError as e:
    blocked = 'already in use' in str(e)
sock.close()
assert blocked, 'Expected acquire_instance_lock to reject busy port'

# 2. load_model_once reports honest degraded status when torch/transformers absent
worker.load_model_once()
hp = worker.build_health_payload()
assert hp['status'] == 'degraded', f"Expected degraded, got {hp['status']}"
assert hp['ready'] is False
assert 'error' in hp and hp['error']
print(json.dumps({'port_guard': True, 'status': hp['status'], 'ready': hp['ready'], 'has_error': bool(hp['error'])}))
`,
      ],
      { encoding: 'utf-8' }
    ).trim();
    const parsed = JSON.parse(out.split('\n').pop() || '{}');
    assert.equal(parsed.port_guard, true);
    assert.equal(parsed.status, 'degraded');
    assert.equal(parsed.ready, false);
    assert.equal(parsed.has_error, true);
  });
} finally {
  if (prevUrl === undefined) delete process.env.CV_WORKER_URL;
  else process.env.CV_WORKER_URL = prevUrl;
  mockServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`WORKER CONTRACT SUITE: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
