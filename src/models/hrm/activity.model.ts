import type { PoolClient } from "pg";
import { query, runQuery } from "../../config/db";

export interface AuditLogInput {
  actorUserId?: string | null;
  actorEmployeeId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  oldValues?: unknown;
  newValues?: unknown;
  metadata?: unknown;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface AuditLogRecord {
  id: number;
  actor_user_id: string | null;
  actor_employee_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  old_values: unknown;
  new_values: unknown;
  metadata: unknown;
  ip_address: string | null;
  user_agent: string | null;
  created_at: string;
}

export interface NotificationRecord {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

export interface ActivitySessionRecord {
  id: string;
  user_id: string;
  employee_id: string | null;
  refresh_token_hash: string | null;
  login_at: string;
  last_seen_at: string;
  last_active_at: string | null;
  active_seconds: number;
  logout_at: string | null;
  ended_reason: string | null;
  ip_address: string | null;
  user_agent: string | null;
  created_at: string;
  updated_at: string;
  duration_seconds?: number;
  user_name?: string | null;
  user_email?: string | null;
  employee_name?: string | null;
  employee_code?: string | null;
}

export const HrmActivityModel = {
  async insertAudit(input: AuditLogInput, client?: PoolClient): Promise<void> {
    await runQuery(
      client,
      `INSERT INTO hrm_audit_logs
         (actor_user_id, actor_employee_id, actor_name, actor_email, action, entity_type,
          entity_id, old_values, new_values, metadata, ip_address, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        input.actorUserId ?? null,
        input.actorEmployeeId ?? null,
        input.actorName ?? null,
        input.actorEmail ?? null,
        input.action,
        input.entityType,
        input.entityId ?? null,
        input.oldValues === undefined ? null : JSON.stringify(input.oldValues),
        input.newValues === undefined ? null : JSON.stringify(input.newValues),
        input.metadata === undefined ? null : JSON.stringify(input.metadata),
        input.ipAddress ?? null,
        input.userAgent ?? null,
      ],
    );
  },

  async listAudit(filters: {
    actorUserId?: string;
    actorEmployeeId?: string;
    selfUserId?: string;
    selfEmployeeId?: string;
    entityType?: string;
    entityId?: string;
    action?: string;
    from?: string;
    to?: string;
    page: number;
    limit: number;
  }): Promise<{ logs: AuditLogRecord[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (filters.selfUserId && filters.selfEmployeeId) {
      conditions.push(
        `(actor_user_id = $${idx} OR (entity_type = 'employee' AND entity_id = $${idx + 1}) OR actor_employee_id = $${idx + 2})`,
      );
      values.push(filters.selfUserId, filters.selfEmployeeId, filters.selfEmployeeId);
      idx += 3;
    } else {
      if (filters.actorUserId) {
        conditions.push(`actor_user_id = $${idx++}`);
        values.push(filters.actorUserId);
      }
      if (filters.actorEmployeeId) {
        conditions.push(`actor_employee_id = $${idx++}`);
        values.push(filters.actorEmployeeId);
      }
    }
    if (filters.entityType) {
      conditions.push(`entity_type = $${idx++}`);
      values.push(filters.entityType);
    }
    if (filters.entityId) {
      conditions.push(`entity_id = $${idx++}`);
      values.push(filters.entityId);
    }
    if (filters.action) {
      conditions.push(`action ILIKE $${idx++}`);
      values.push(`%${filters.action}%`);
    }
    if (filters.from) {
      conditions.push(`created_at >= $${idx++}::date`);
      values.push(filters.from);
    }
    if (filters.to) {
      conditions.push(`created_at < ($${idx++}::date + INTERVAL '1 day')`);
      values.push(filters.to);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const offset = (filters.page - 1) * filters.limit;
    const [countRes, listRes] = await Promise.all([
      query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM hrm_audit_logs ${where}`, values),
      query<AuditLogRecord>(
        `SELECT * FROM hrm_audit_logs ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, filters.limit, offset],
      ),
    ]);
    return { logs: listRes.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async createNotification(
    input: {
      userId: string;
      type: string;
      title: string;
      body: string;
      link?: string | null;
    },
    client?: PoolClient,
  ): Promise<NotificationRecord> {
    const { rows } = await runQuery<NotificationRecord>(
      client,
      `INSERT INTO notifications (user_id, type, title, body, link)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [input.userId, input.type, input.title, input.body, input.link ?? null],
    );
    return rows[0];
  },

  async listNotifications(userId: string, limit = 50): Promise<NotificationRecord[]> {
    const { rows } = await query<NotificationRecord>(
      `SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    );
    return rows;
  },

  async unreadNotificationCount(userId: string): Promise<number> {
    const { rows } = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM notifications WHERE user_id = $1 AND read_at IS NULL`,
      [userId],
    );
    return Number(rows[0]?.count ?? 0);
  },

  async markNotificationRead(userId: string, id: string): Promise<NotificationRecord | null> {
    const { rows } = await query<NotificationRecord>(
      `UPDATE notifications SET read_at = COALESCE(read_at, NOW())
       WHERE id = $1 AND user_id = $2 RETURNING *`,
      [id, userId],
    );
    return rows[0] ?? null;
  },

  async markAllNotificationsRead(userId: string): Promise<void> {
    await query(`UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL`, [
      userId,
    ]);
  },

  /* ----------------------- Session / activity tracking ------------------- */
  async createSession(input: {
    id: string;
    userId: string;
    employeeId?: string | null;
    refreshTokenHash: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<void> {
    await query(
      `INSERT INTO user_activity_sessions
         (id, user_id, employee_id, refresh_token_hash, login_at, last_seen_at, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, NOW(), NOW(), $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [
        input.id,
        input.userId,
        input.employeeId ?? null,
        input.refreshTokenHash,
        input.ipAddress ?? null,
        input.userAgent ?? null,
      ],
    );
  },

  /** Keep the same session row across refresh-token rotation. */
  async rotateSessionToken(input: {
    sessionId: string;
    userId: string;
    newRefreshTokenHash: string;
    employeeId?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<void> {
    const { rows } = await query<{ id: string }>(
      `UPDATE user_activity_sessions SET
         refresh_token_hash = $3,
         last_seen_at = NOW(),
         updated_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING id`,
      [input.sessionId, input.userId, input.newRefreshTokenHash],
    );
    if (rows[0]) return;
    await this.createSession({
      id: input.sessionId,
      userId: input.userId,
      employeeId: input.employeeId ?? null,
      refreshTokenHash: input.newRefreshTokenHash,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    });
  },

  async closeSessionByTokenHash(
    tokenHash: string,
    reason: "logout" | "rotated" | "expired" | "admin" = "logout",
  ): Promise<ActivitySessionRecord | null> {
    const { rows } = await query<ActivitySessionRecord>(
      `UPDATE user_activity_sessions SET
         logout_at = COALESCE(logout_at, NOW()),
         ended_reason = COALESCE(ended_reason, $2),
         updated_at = NOW()
       WHERE refresh_token_hash = $1
       RETURNING *`,
      [tokenHash, reason],
    );
    return rows[0] ?? null;
  },

  async closeSessionsForUser(userId: string, reason: "admin" | "logout" = "admin"): Promise<void> {
    await query(
      `UPDATE user_activity_sessions SET
         logout_at = COALESCE(logout_at, NOW()),
         ended_reason = COALESCE(ended_reason, $2),
         updated_at = NOW()
       WHERE user_id = $1 AND logout_at IS NULL`,
      [userId, reason],
    );
  },

  /**
   * Heartbeat for active usage. Only sessions that are still open are touched.
   * Active seconds are accumulated server-side with a cap per heartbeat so an
   * idle tab (which sends no heartbeats) is not counted as active usage.
   */
  async touchSession(input: {
    sessionId: string;
    userId: string;
    active: boolean;
  }): Promise<ActivitySessionRecord | null> {
    const { rows } = await query<ActivitySessionRecord>(
      `UPDATE user_activity_sessions SET
         last_seen_at = NOW(),
         last_active_at = CASE WHEN $3::boolean THEN NOW() ELSE last_active_at END,
         active_seconds = active_seconds + CASE
           WHEN $3::boolean THEN
             LEAST(
               CASE
                 WHEN last_active_at IS NULL THEN 30
                 WHEN EXTRACT(EPOCH FROM (NOW() - last_active_at)) > 300 THEN 30
                 ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - last_active_at))))::int
               END,
               75
             )
           ELSE 0
         END,
         updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND logout_at IS NULL
       RETURNING *`,
      [input.sessionId, input.userId, input.active],
    );
    return rows[0] ?? null;
  },

  async listSessions(filters: {
    userId?: string;
    employeeId?: string;
    from?: string;
    to?: string;
    page: number;
    limit: number;
  }): Promise<{ sessions: ActivitySessionRecord[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (filters.userId) {
      conditions.push(`s.user_id = $${idx++}`);
      values.push(filters.userId);
    }
    if (filters.employeeId) {
      conditions.push(`s.employee_id = $${idx++}`);
      values.push(filters.employeeId);
    }
    if (filters.from) {
      conditions.push(`(s.login_at AT TIME ZONE 'Asia/Dhaka')::date >= $${idx++}::date`);
      values.push(filters.from);
    }
    if (filters.to) {
      conditions.push(`(s.login_at AT TIME ZONE 'Asia/Dhaka')::date <= $${idx++}::date`);
      values.push(filters.to);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const offset = (filters.page - 1) * filters.limit;
    const durationExpr = `GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(s.logout_at, s.last_seen_at) - s.login_at))))::int`;
    const [countRes, listRes] = await Promise.all([
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM user_activity_sessions s ${where}`,
        values,
      ),
      query<ActivitySessionRecord>(
        `SELECT s.*, ${durationExpr} AS duration_seconds,
                u.full_name AS user_name, u.email AS user_email,
                eu.full_name AS employee_name, e.employee_code
         FROM user_activity_sessions s
         JOIN users u ON u.id = s.user_id
         LEFT JOIN employees e ON e.id = s.employee_id
         LEFT JOIN users eu ON eu.id = e.user_id
         ${where}
         ORDER BY s.login_at DESC
         LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, filters.limit, offset],
      ),
    ]);
    return { sessions: listRes.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  },

  async sessionSummaryForUser(userId: string): Promise<{
    total_sessions: number;
    total_session_seconds: number;
    total_active_seconds: number;
    today_sessions: number;
    today_session_seconds: number;
    today_active_seconds: number;
    open_sessions: number;
  }> {
    const durationExpr = `GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(logout_at, last_seen_at) - login_at))))::int`;
    const { rows } = await query<{
      total_sessions: number;
      total_session_seconds: number;
      total_active_seconds: number;
      today_sessions: number;
      today_session_seconds: number;
      today_active_seconds: number;
      open_sessions: number;
    }>(
      `SELECT
         COUNT(*)::int AS total_sessions,
         COALESCE(SUM(${durationExpr}), 0)::int AS total_session_seconds,
         COALESCE(SUM(active_seconds), 0)::int AS total_active_seconds,
         COUNT(*) FILTER (WHERE (login_at AT TIME ZONE 'Asia/Dhaka')::date = (NOW() AT TIME ZONE 'Asia/Dhaka')::date)::int AS today_sessions,
         COALESCE(SUM(${durationExpr}) FILTER (WHERE (login_at AT TIME ZONE 'Asia/Dhaka')::date = (NOW() AT TIME ZONE 'Asia/Dhaka')::date), 0)::int AS today_session_seconds,
         COALESCE(SUM(active_seconds) FILTER (WHERE (login_at AT TIME ZONE 'Asia/Dhaka')::date = (NOW() AT TIME ZONE 'Asia/Dhaka')::date), 0)::int AS today_active_seconds,
         COUNT(*) FILTER (WHERE logout_at IS NULL)::int AS open_sessions
       FROM user_activity_sessions
       WHERE user_id = $1`,
      [userId],
    );
    return (
      rows[0] ?? {
        total_sessions: 0,
        total_session_seconds: 0,
        total_active_seconds: 0,
        today_sessions: 0,
        today_session_seconds: 0,
        today_active_seconds: 0,
        open_sessions: 0,
      }
    );
  },

  async sessionSummaryAll(filters?: { from?: string; to?: string }): Promise<{
    total_sessions: number;
    total_session_seconds: number;
    total_active_seconds: number;
    today_sessions: number;
    today_session_seconds: number;
    today_active_seconds: number;
    today_active_users: number;
  }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    if (filters?.from) {
      conditions.push(`(login_at AT TIME ZONE 'Asia/Dhaka')::date >= $${idx++}::date`);
      values.push(filters.from);
    }
    if (filters?.to) {
      conditions.push(`(login_at AT TIME ZONE 'Asia/Dhaka')::date <= $${idx++}::date`);
      values.push(filters.to);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const durationExpr = `GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(logout_at, last_seen_at) - login_at))))::int`;
    const todayCond = `(login_at AT TIME ZONE 'Asia/Dhaka')::date = (NOW() AT TIME ZONE 'Asia/Dhaka')::date`;
    const { rows } = await query<{
      total_sessions: number;
      total_session_seconds: number;
      total_active_seconds: number;
      today_sessions: number;
      today_session_seconds: number;
      today_active_seconds: number;
      today_active_users: number;
    }>(
      `SELECT
         COUNT(*)::int AS total_sessions,
         COALESCE(SUM(${durationExpr}), 0)::int AS total_session_seconds,
         COALESCE(SUM(active_seconds), 0)::int AS total_active_seconds,
         COUNT(*) FILTER (WHERE ${todayCond})::int AS today_sessions,
         COALESCE(SUM(${durationExpr}) FILTER (WHERE ${todayCond}), 0)::int AS today_session_seconds,
         COALESCE(SUM(active_seconds) FILTER (WHERE ${todayCond}), 0)::int AS today_active_seconds,
         COUNT(DISTINCT user_id) FILTER (WHERE ${todayCond} AND active_seconds > 0)::int AS today_active_users
       FROM user_activity_sessions ${where}`,
      values,
    );
    return (
      rows[0] ?? {
        total_sessions: 0,
        total_session_seconds: 0,
        total_active_seconds: 0,
        today_sessions: 0,
        today_session_seconds: 0,
        today_active_seconds: 0,
        today_active_users: 0,
      }
    );
  },
};
