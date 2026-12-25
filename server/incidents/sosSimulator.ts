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
      'SELECT * FROM sos_simulations WHERE incident_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1'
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
           ORDER BY s.updated_at DESC, s.rowid DESC LIMIT 50`
        )
        .all(sessionId) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT s.*, i.title as incident_title
           FROM sos_simulations s
           LEFT JOIN incidents i ON i.id = s.incident_id
           ORDER BY s.updated_at DESC, s.rowid DESC LIMIT 50`
        )
        .all() as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    ...mapSosRow(r),
    incidentTitle: r.incident_title ? String(r.incident_title) : undefined,
  }));
}

function clearIncidentTimer(incidentId: string): void {
  const activeTimer = activeTimers.get(incidentId);
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimers.delete(incidentId);
  }
}

/**
 * Recovers persisted countdown rows whose in-memory timer was lost or expired (e.g. server restart).
 * Fail-safe policy: interrupted or expired countdowns are transitioned to 'cancelled' with an
 * explicit recoveryReason inside simulated_payload — never silently auto-dispatched and never
 * allowed to permanently lock the incident.
 */
export function recoverStaleSosCountdowns(nowMs = Date.now()): {
  recoveredExpired: number;
  recoveredInterrupted: number;
  recoveredIds: string[];
} {
  const db = getDb();
  const nowIso = new Date(nowMs).toISOString();
  let recoveredExpired = 0;
  let recoveredInterrupted = 0;
  const recoveredIds: string[] = [];

  db.exec('BEGIN IMMEDIATE;');
  try {
    const rows = db
      .prepare(`SELECT id, incident_id, session_id, ends_at FROM sos_simulations WHERE state = 'countdown'`)
      .all() as Array<{ id: string; incident_id: string; session_id: string; ends_at: string | null }>;

    const updateStmt = db.prepare(
      `UPDATE sos_simulations
       SET state = 'cancelled', cancelled_at = ?, simulated_payload = ?, updated_at = ?
       WHERE id = ? AND state = 'countdown'`
    );

    for (const row of rows) {
      const endsAtMs = row.ends_at ? new Date(row.ends_at).getTime() : NaN;
      const isExpired = !Number.isFinite(endsAtMs) || endsAtMs <= nowMs;
      const hasLiveTimer = activeTimers.has(String(row.incident_id));

      // Keep genuinely live, non-expired in-process timers untouched.
      if (!isExpired && hasLiveTimer) continue;

      clearIncidentTimer(String(row.incident_id));
      const reason = isExpired ? 'countdown_expired_on_recovery' : 'interrupted_by_server_restart';
      const payload = JSON.stringify({
        mode: 'SIMULATION_ONLY',
        recoveryReason: reason,
        originalEndsAt: row.ends_at,
        recoveredAt: nowIso,
        disclaimer: 'NO REAL EMERGENCY MESSAGE, SMS, OR CALL WAS SENT.',
      });
      const res = updateStmt.run(nowIso, payload, nowIso, String(row.id));
      if (Number(res.changes || 0) > 0) {
        recoveredIds.push(String(row.id));
        if (isExpired) recoveredExpired += 1;
        else recoveredInterrupted += 1;
      }
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  for (const simId of recoveredIds) {
    const updatedRow = db
      .prepare('SELECT * FROM sos_simulations WHERE id = ?')
      .get(simId) as Record<string, unknown> | undefined;
    if (updatedRow) {
      wsHub.broadcast(String(updatedRow.session_id), {
        type: 'sos',
        sessionId: String(updatedRow.session_id),
        sos: mapSosRow(updatedRow),
      });
    }
  }

  return { recoveredExpired, recoveredInterrupted, recoveredIds };
}

/**
 * Cancels any active countdown when an operator revokes incident confirmation.
 */
export function cancelActiveSosForIncident(
  incidentId: string,
  reason = 'operator_revoked_confirmation'
): SOSSimulationRecord | null {
  const db = getDb();
  clearIncidentTimer(incidentId);
  const nowIso = new Date().toISOString();
  let updatedSimId: string | null = null;

  db.exec('BEGIN IMMEDIATE;');
  try {
    const active = db
      .prepare(
        `SELECT id FROM sos_simulations WHERE incident_id = ? AND state = 'countdown' ORDER BY updated_at DESC LIMIT 1`
      )
      .get(incidentId) as { id?: string } | undefined;

    if (active?.id) {
      const payload = JSON.stringify({
        mode: 'SIMULATION_ONLY',
        cancellationReason: reason,
        cancelledAt: nowIso,
        disclaimer: 'NO REAL EMERGENCY MESSAGE, SMS, OR CALL WAS SENT.',
      });
      const res = db
        .prepare(
          `UPDATE sos_simulations
           SET state = 'cancelled', cancelled_at = ?, simulated_payload = ?, updated_at = ?
           WHERE id = ? AND state = 'countdown'`
        )
        .run(nowIso, payload, nowIso, active.id);
      if (Number(res.changes || 0) > 0) updatedSimId = active.id;
    }
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // transaction already rolled back
    }
    throw err;
  }

  if (!updatedSimId) return null;
  const updated = db
    .prepare('SELECT * FROM sos_simulations WHERE id = ?')
    .get(updatedSimId) as Record<string, unknown>;
  const record = mapSosRow(updated);
  wsHub.broadcast(record.sessionId, {
    type: 'sos',
    sessionId: record.sessionId,
    sos: record,
  });
  return record;
}

export function startSosSimulation(incidentId: string): SOSSimulationRecord {
  const db = getDb();

  // First clear any expired countdown rows so a stale record never locks a valid incident.
  const nowMs = Date.now();
  const expiredRows = db
    .prepare(`SELECT id, ends_at FROM sos_simulations WHERE incident_id = ? AND state = 'countdown'`)
    .all(incidentId) as Array<{ id: string; ends_at: string | null }>;
  if (expiredRows.some((r) => !r.ends_at || new Date(r.ends_at).getTime() <= nowMs)) {
    recoverStaleSosCountdowns(nowMs);
  }

  let simId = '';
  let sessionId = '';
  let incidentTitle = '';
  let incidentSeverity = '';
  let incidentTs = 0;

  try {
    db.exec('BEGIN IMMEDIATE;');
    const incident = db
      .prepare('SELECT id, session_id, title, severity, timestamp_sec, review_status FROM incidents WHERE id = ?')
      .get(incidentId) as Record<string, unknown> | undefined;

    if (!incident) {
      db.exec('ROLLBACK;');
      throw new SosStateError('Incident not found.', 404);
    }

    // Enforce strict state machine: Risk/Collision Candidate -> Evidence Review -> Operator Confirmation -> SOS
    if (String(incident.review_status) !== 'confirmed') {
      db.exec('ROLLBACK;');
      throw new SosStateError(
        'Operator must review evidence and confirm this incident before starting SOS simulation.',
        409
      );
    }

    // Prevent duplicate SOS triggers for the same incident (DB authoritative)
    const existing = db
      .prepare(
        `SELECT id, state FROM sos_simulations
         WHERE incident_id = ? AND state IN ('countdown', 'sent_simulated')
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(incidentId) as { id?: string; state?: string } | undefined;

    if (existing?.state === 'countdown') {
      db.exec('ROLLBACK;');
      throw new SosStateError('SOS simulation countdown is already active for this incident.', 409);
    }
    if (existing?.state === 'sent_simulated') {
      db.exec('ROLLBACK;');
      throw new SosStateError('Simulated SOS has already been recorded for this incident (duplicate prevented).', 409);
    }

    const now = new Date();
    const endsAt = new Date(now.getTime() + COUNTDOWN_SECONDS * 1000);
    simId = `sos_${crypto.randomBytes(6).toString('hex')}`;
    sessionId = String(incident.session_id);
    incidentTitle = String(incident.title);
    incidentSeverity = String(incident.severity);
    incidentTs = Number(incident.timestamp_sec);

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
    db.exec('COMMIT;');
  } catch (err: unknown) {
    if (err instanceof SosStateError) throw err;
    try {
      db.exec('ROLLBACK;');
    } catch {
      // transaction already rolled back
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint/i.test(msg)) {
      throw new SosStateError('SOS simulation is already active or sent for this incident (duplicate prevented).', 409);
    }
    throw new SosStateError(`Database error starting SOS simulation: ${msg}`, 500);
  }

  // Schedule completion of simulated SOS after 10 seconds (NO real SMS/call/dispatch)
  const timer = setTimeout(() => {
    try {
      finalizeSosCountdown(simId, incidentId, sessionId, incidentTitle, incidentSeverity, incidentTs);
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

/**
 * Atomically finalizes a countdown row after re-checking BOTH countdown state AND
 * current operator confirmation status in SQLite. Exported for deterministic testing.
 */
export function finalizeSosCountdown(
  simId: string,
  incidentId: string,
  sessionId: string,
  incidentTitle: string,
  incidentSeverity: string,
  incidentTs: number
): SOSSimulationRecord | null {
  const db = getDb();
  let finalRecord: SOSSimulationRecord | null = null;

  try {
    db.exec('BEGIN IMMEDIATE;');
    const current = db
      .prepare('SELECT state FROM sos_simulations WHERE id = ?')
      .get(simId) as { state?: string } | undefined;
    if (!current || current.state !== 'countdown') {
      db.exec('ROLLBACK;');
      return null;
    }

    const inc = db
      .prepare('SELECT review_status FROM incidents WHERE id = ?')
      .get(incidentId) as { review_status?: string } | undefined;
    const nowIso = new Date().toISOString();

    if (!inc || String(inc.review_status) !== 'confirmed') {
      const revokedPayload = JSON.stringify({
        mode: 'SIMULATION_ONLY',
        cancellationReason: 'operator_confirmation_revoked_before_dispatch',
        cancelledAt: nowIso,
        disclaimer: 'NO REAL EMERGENCY MESSAGE, SMS, OR CALL WAS SENT.',
      });
      db.prepare(
        `UPDATE sos_simulations
         SET state = 'cancelled', cancelled_at = ?, simulated_payload = ?, updated_at = ?
         WHERE id = ? AND state = 'countdown'`
      ).run(nowIso, revokedPayload, nowIso, simId);
    } else {
      const mockPayload = JSON.stringify({
        mode: 'SIMULATION_ONLY',
        disclaimer: 'NO REAL EMERGENCY MESSAGE, SMS, OR CALL WAS SENT.',
        incidentId,
        sessionId,
        incidentTitle,
        severity: incidentSeverity,
        videoTimestampSec: incidentTs,
        simulatedDispatchAt: nowIso,
        simulatedRecipients: ['Simulated Control Room Console (Mock)'],
      });
      db.prepare(
        `UPDATE sos_simulations
         SET state = 'sent_simulated', sent_at = ?, simulated_payload = ?, updated_at = ?
         WHERE id = ? AND state = 'countdown'`
      ).run(nowIso, mockPayload, nowIso, simId);
    }

    db.exec('COMMIT;');
    const updatedRow = db
      .prepare('SELECT * FROM sos_simulations WHERE id = ?')
      .get(simId) as Record<string, unknown> | undefined;
    if (updatedRow) finalRecord = mapSosRow(updatedRow);
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    console.warn('SOS finalization failed safely:', err instanceof Error ? err.message : String(err));
    return null;
  }

  if (finalRecord) {
    wsHub.broadcast(sessionId, {
      type: 'sos',
      sessionId,
      sos: finalRecord,
    });
  }
  return finalRecord;
}

export function cancelSosSimulation(incidentId: string): SOSSimulationRecord {
  const db = getDb();
  clearIncidentTimer(incidentId);

  let updatedSimId: string | null = null;
  let sessionId = '';
  const nowIso = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE;');
  try {
    const latest = db
      .prepare('SELECT id, session_id, state FROM sos_simulations WHERE incident_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1')
      .get(incidentId) as { id?: string; session_id?: string; state?: string } | undefined;

    if (!latest?.id) {
      db.exec('ROLLBACK;');
      throw new SosStateError('No SOS simulation found for this incident.', 404);
    }

    updatedSimId = String(latest.id);
    sessionId = String(latest.session_id);

    if (String(latest.state) === 'countdown') {
      const payload = JSON.stringify({
        mode: 'SIMULATION_ONLY',
        cancellationReason: 'operator_cancelled',
        cancelledAt: nowIso,
        disclaimer: 'NO REAL EMERGENCY MESSAGE, SMS, OR CALL WAS SENT.',
      });
      db.prepare(
        `UPDATE sos_simulations
         SET state = 'cancelled', cancelled_at = ?, simulated_payload = ?, updated_at = ?
         WHERE id = ? AND state = 'countdown'`
      ).run(nowIso, payload, nowIso, updatedSimId);
    }
    db.exec('COMMIT;');
  } catch (err) {
    if (err instanceof SosStateError) throw err;
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw new SosStateError(err instanceof Error ? err.message : 'Unable to cancel SOS simulation.', 500);
  }

  const updated = db
    .prepare('SELECT * FROM sos_simulations WHERE id = ?')
    .get(updatedSimId) as Record<string, unknown>;
  const record = mapSosRow(updated);
  wsHub.broadcast(sessionId, {
    type: 'sos',
    sessionId,
    sos: record,
  });
  return record;
}
