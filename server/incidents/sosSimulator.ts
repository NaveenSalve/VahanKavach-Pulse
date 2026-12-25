import crypto from 'node:crypto';
import { getDb, mapSosRow } from '../database/db.ts';
import type { SOSSimulationRecord } from '../../src/types/api.ts';
import { wsHub } from '../services/wsHub.ts';

const activeTimers = new Map<string, NodeJS.Timeout>();

const COUNTDOWN_SECONDS = 10;

export function getLatestSosForIncident(incidentId: string): SOSSimulationRecord | null {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT * FROM sos_simulations WHERE incident_id = ? ORDER BY updated_at DESC LIMIT 1'
    )
    .get(incidentId) as Record<string, unknown> | undefined;
  return row ? mapSosRow(row) : null;
}

export class SosStateError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 409) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function listSosLog(sessionId?: string): Array<SOSSimulationRecord & { incidentTitle?: string }> {
  const db = getDb();
  const rows = sessionId
    ? (db
        .prepare(
          `SELECT s.*, i.title as incident_title
           FROM sos_simulations s
           LEFT JOIN incidents i ON i.id = s.incident_id
           WHERE s.session_id = ?
           ORDER BY s.updated_at DESC LIMIT 50`
        )
        .all(sessionId) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT s.*, i.title as incident_title
           FROM sos_simulations s
           LEFT JOIN incidents i ON i.id = s.incident_id
           ORDER BY s.updated_at DESC LIMIT 50`
        )
        .all() as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    ...mapSosRow(r),
    incidentTitle: r.incident_title ? String(r.incident_title) : undefined,
  }));
}

export function startSosSimulation(incidentId: string): SOSSimulationRecord {
  const db = getDb();
  const incident = db
    .prepare('SELECT id, session_id, title, severity, timestamp_sec, review_status FROM incidents WHERE id = ?')
    .get(incidentId) as Record<string, unknown> | undefined;

  if (!incident) {
    throw new SosStateError('Incident not found.', 404);
  }

  // Enforce strict state machine: Risk/Collision Candidate -> Evidence Review -> Operator Confirmation -> SOS
  if (String(incident.review_status) !== 'confirmed') {
    throw new SosStateError(
      'Operator must review evidence and confirm this incident before starting SOS simulation.',
      409
    );
  }

  // Prevent duplicate SOS triggers for the same incident
  const existing = db
    .prepare(
      `SELECT id, state FROM sos_simulations
       WHERE incident_id = ? AND state IN ('countdown', 'sent_simulated')
       ORDER BY updated_at DESC LIMIT 1`
    )
    .get(incidentId) as { id?: string; state?: string } | undefined;

  if (existing?.state === 'countdown') {
    throw new SosStateError('SOS simulation countdown is already active for this incident.', 409);
  }
  if (existing?.state === 'sent_simulated') {
    throw new SosStateError('Simulated SOS has already been recorded for this incident (duplicate prevented).', 409);
  }

  const now = new Date();
  const endsAt = new Date(now.getTime() + COUNTDOWN_SECONDS * 1000);
  const simId = `sos_${crypto.randomBytes(6).toString('hex')}`;
  const sessionId = String(incident.session_id);

  db.prepare(
    `INSERT INTO sos_simulations
     (id, incident_id, session_id, state, countdown_seconds, started_at, ends_at, cancelled_at, sent_at, simulated_payload, updated_at)
     VALUES (?, ?, ?, 'countdown', ?, ?, ?, NULL, NULL, NULL, ?)`
  ).run(
    simId,
    incidentId,
    sessionId,
    COUNTDOWN_SECONDS,
    now.toISOString(),
    endsAt.toISOString(),
    now.toISOString()
  );

  // Schedule completion of simulated SOS after 10 seconds (NO real SMS/call/dispatch)
  const timer = setTimeout(() => {
    try {
      const current = db
        .prepare('SELECT state FROM sos_simulations WHERE id = ?')
        .get(simId) as { state?: string } | undefined;
      if (!current || current.state !== 'countdown') return;

      const sentAt = new Date().toISOString();
      const mockPayload = JSON.stringify({
        mode: 'SIMULATION_ONLY',
        disclaimer: 'NO REAL EMERGENCY MESSAGE, SMS, OR CALL WAS SENT.',
        incidentId,
        sessionId,
        incidentTitle: String(incident.title),
        severity: String(incident.severity),
        videoTimestampSec: Number(incident.timestamp_sec),
        simulatedDispatchAt: sentAt,
        simulatedRecipients: ['Simulated Control Room Console (Mock)'],
      });

      db.prepare(
        `UPDATE sos_simulations
         SET state = 'sent_simulated', sent_at = ?, simulated_payload = ?, updated_at = ?
         WHERE id = ?`
      ).run(sentAt, mockPayload, sentAt, simId);

      const updatedRow = db
        .prepare('SELECT * FROM sos_simulations WHERE id = ?')
        .get(simId) as Record<string, unknown>;
      wsHub.broadcast(sessionId, {
        type: 'sos',
        sessionId,
        sos: mapSosRow(updatedRow),
      });
    } finally {
      activeTimers.delete(incidentId);
    }
  }, COUNTDOWN_SECONDS * 1000);

  activeTimers.set(incidentId, timer);

  const row = db
    .prepare('SELECT * FROM sos_simulations WHERE id = ?')
    .get(simId) as Record<string, unknown>;
  const record = mapSosRow(row);
  wsHub.broadcast(sessionId, {
    type: 'sos',
    sessionId,
    sos: record,
  });
  return record;
}

export function cancelSosSimulation(incidentId: string): SOSSimulationRecord {
  const db = getDb();
  const activeTimer = activeTimers.get(incidentId);
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimers.delete(incidentId);
  }

  const latest = db
    .prepare('SELECT * FROM sos_simulations WHERE incident_id = ? ORDER BY updated_at DESC LIMIT 1')
    .get(incidentId) as Record<string, unknown> | undefined;

  if (!latest) {
    throw new Error('No SOS simulation found for this incident.');
  }

  const simId = String(latest.id);
  const sessionId = String(latest.session_id);
  const nowIso = new Date().toISOString();

  if (String(latest.state) === 'countdown') {
    db.prepare(
      `UPDATE sos_simulations SET state = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?`
    ).run(nowIso, nowIso, simId);
  }

  const updated = db
    .prepare('SELECT * FROM sos_simulations WHERE id = ?')
    .get(simId) as Record<string, unknown>;
  const record = mapSosRow(updated);
  wsHub.broadcast(sessionId, {
    type: 'sos',
    sessionId,
    sos: record,
  });
  return record;
}
