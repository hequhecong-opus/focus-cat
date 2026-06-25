import { EventEmitter } from 'events';
import { getDatabase } from './database';

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface FocusSessionState {
  status: 'idle' | 'active' | 'paused' | 'break' | 'completed';
  durationMinutes: number;
  elapsedSeconds: number;
  remainingSeconds: number;
  goal: string;
  startedAt: number | null;
  distractionCount: number;
}

export interface FocusSessionStats {
  totalSessions: number;
  totalMinutes: number;
  longestSessionMinutes: number;
  todayDeepWorkMinutes: number;
}

export interface StartSessionOptions {
  durationMinutes: number;
  goal?: string;
}

interface CompletedSessionRecord {
  startedAt: number;
  endedAt: number;
  durationMinutes: number;
  elapsedSeconds: number;
  goal: string;
  distractionCount: number;
  completedFully: boolean;
}

// ---------------------------------------------------------------------------
// FocusSession
// ---------------------------------------------------------------------------

/**
 * Manages user-initiated focus sessions with timer, goals, and state tracking.
 *
 * Emits the following events:
 * - `session-start`      payload: {@link FocusSessionState}
 * - `session-end`        payload: { state: FocusSessionState; reason: string }
 * - `session-tick`       payload: {@link FocusSessionState}
 * - `session-pause`      payload: {@link FocusSessionState}
 * - `session-resume`     payload: {@link FocusSessionState}
 * - `session-distracted` payload: {@link FocusSessionState}
 */
export class FocusSession extends EventEmitter {
  private status: FocusSessionState['status'] = 'idle';
  private durationMinutes = 0;
  private elapsedSeconds = 0;
  private goal = '';
  private startedAt: number | null = null;
  private distractionCount = 0;
  private pausedAt: number | null = null;
  private totalPausedMs = 0;

  private tickInterval: ReturnType<typeof setInterval> | null = null;

  /** In-memory store of today's completed sessions. */
  private completedSessions: CompletedSessionRecord[] = [];

  /** Tracks the calendar day (YYYY-MM-DD) for automatic daily reset. */
  private currentDay: string = FocusSession.todayKey();

  /** 持久化表是否已确保创建（懒建，避免每次 persist 都 exec DDL） */
  private tableEnsured: boolean = false;

  /**
   * 启动时从 DB 恢复今日已完成的会话记录，避免 crash/restart 后统计丢失。
   * DB 不可用时静默降级为空集合，保持原有内存态行为。
   */
  constructor() {
    super();
    this.loadTodayCompletedSessions();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Start a new focus session.
   *
   * @param options - Configuration for the session.
   * @param options.durationMinutes - Total duration of the session in minutes (must be > 0).
   * @param options.goal - Optional description of what the user intends to focus on.
   * @throws Error if a session is already active or paused.
   */
  startSession(options: StartSessionOptions): void {
    if (this.status === 'active' || this.status === 'paused') {
      throw new Error(
        `Cannot start a new session while current session is "${this.status}".`
      );
    }

    if (options.durationMinutes <= 0) {
      throw new Error('durationMinutes must be a positive number.');
    }

    this.resetDayIfNeeded();

    this.durationMinutes = options.durationMinutes;
    this.goal = options.goal ?? '';
    this.elapsedSeconds = 0;
    this.distractionCount = 0;
    this.startedAt = Date.now();
    this.pausedAt = null;
    this.totalPausedMs = 0;
    this.status = 'active';

    this.startTicking();
    this.emit('session-start', this.getState());
  }

  /**
   * End the current session immediately, regardless of remaining time.
   *
   * If no session is active or paused this is a no-op.
   */
  endSession(): void {
    if (this.status !== 'active' && this.status !== 'paused') {
      return;
    }

    this.stopTicking();
    const reason = 'manual';
    this.finalizeSession(reason);
  }

  /**
   * Pause the active session. Timer stops counting.
   *
   * @throws Error if the session is not in 'active' state.
   */
  pauseSession(): void {
    if (this.status !== 'active') {
      throw new Error(`Cannot pause session in "${this.status}" state.`);
    }

    this.stopTicking();
    this.pausedAt = Date.now();
    this.status = 'paused';
    this.emit('session-pause', this.getState());
  }

  /**
   * Resume a previously paused session.
   *
   * @throws Error if the session is not in 'paused' state.
   */
  resumeSession(): void {
    if (this.status !== 'paused') {
      throw new Error(`Cannot resume session in "${this.status}" state.`);
    }

    if (this.pausedAt !== null) {
      this.totalPausedMs += Date.now() - this.pausedAt;
      this.pausedAt = null;
    }

    this.status = 'active';
    this.startTicking();
    this.emit('session-resume', this.getState());
  }

  /**
   * Record a distraction event during the current session.
   * Called by external code (e.g. app-switch detection) when the user
   * leaves the focused context.
   */
  recordDistraction(): void {
    if (this.status !== 'active' && this.status !== 'paused') {
      return;
    }

    this.distractionCount++;
    this.emit('session-distracted', this.getState());
  }

  /**
   * Get the current session state snapshot.
   */
  getState(): FocusSessionState {
    return {
      status: this.status,
      durationMinutes: this.durationMinutes,
      elapsedSeconds: this.elapsedSeconds,
      remainingSeconds: this.getRemainingSeconds(),
      goal: this.goal,
      startedAt: this.startedAt,
      distractionCount: this.distractionCount,
    };
  }

  /**
   * Get the number of seconds remaining in the current session.
   * Returns 0 if no session is active.
   */
  getRemainingSeconds(): number {
    if (this.status === 'idle' || this.status === 'completed' || this.status === 'break') {
      return 0;
    }
    const total = this.durationMinutes * 60;
    return Math.max(0, total - this.elapsedSeconds);
  }

  /**
   * Get the number of seconds elapsed in the current session.
   * Returns 0 if no session is active.
   */
  getElapsedSeconds(): number {
    return this.elapsedSeconds;
  }

  /**
   * Get aggregated statistics for today's completed sessions.
   */
  getTodayStats(): FocusSessionStats {
    this.resetDayIfNeeded();

    const sessions = this.completedSessions;
    const totalSessions = sessions.length;
    const totalMinutes = sessions.reduce(
      (sum, s) => sum + Math.round(s.elapsedSeconds / 60),
      0
    );
    const longestSessionMinutes =
      sessions.length > 0
        ? Math.round(
            Math.max(...sessions.map((s) => s.elapsedSeconds)) / 60
          )
        : 0;

    // Deep work = sessions completed fully (timer reached zero)
    const todayDeepWorkMinutes = sessions
      .filter((s) => s.completedFully)
      .reduce((sum, s) => sum + Math.round(s.elapsedSeconds / 60), 0);

    return {
      totalSessions,
      totalMinutes,
      longestSessionMinutes,
      todayDeepWorkMinutes,
    };
  }

  /**
   * Dispose of the session manager, clearing any active timers.
   * Call this when the application is shutting down.
   */
  dispose(): void {
    this.stopTicking();
    this.removeAllListeners();
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /** 今日 0 点（本地时区）的毫秒时间戳，用于按天过滤持久化记录 */
  private dayStartMs(): number {
    const [year, month, day] = this.currentDay.split('-').map(Number);
    return new Date(year, month - 1, day).getTime();
  }

  /**
   * 幂等创建持久化表（additive：新增独立表，不修改任何既有表/列）。
   * 仅在首次 persist/load 时执行一次 DDL。
   */
  private ensureTable(): void {
    if (this.tableEnsured) return;
    try {
      const db = getDatabase();
      db.exec(`
        CREATE TABLE IF NOT EXISTS focus_session_completed (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          started_at INTEGER NOT NULL,
          ended_at INTEGER NOT NULL,
          duration_minutes INTEGER NOT NULL,
          elapsed_seconds INTEGER NOT NULL,
          goal TEXT NOT NULL DEFAULT '',
          distraction_count INTEGER NOT NULL DEFAULT 0,
          completed_fully INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_focus_session_completed_started ON focus_session_completed(started_at);
      `);
      this.tableEnsured = true;
    } catch (e) {
      // 建表失败（DB 不可用）：保持 tableEnsured=false 以便下次重试，后续 persist/load 各自 try/catch
      console.warn('[FocusSession] ensureTable failed:', e instanceof Error ? e.message : String(e));
    }
  }

  /** 将一条完成会话写入 DB。失败仅 log，不影响会话状态机。 */
  private persistCompletedSession(record: CompletedSessionRecord): void {
    try {
      this.ensureTable();
      const db = getDatabase();
      db.prepare(
        `INSERT INTO focus_session_completed
          (started_at, ended_at, duration_minutes, elapsed_seconds, goal, distraction_count, completed_fully)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        record.startedAt,
        record.endedAt,
        record.durationMinutes,
        record.elapsedSeconds,
        record.goal,
        record.distractionCount,
        record.completedFully ? 1 : 0,
      );
    } catch (e) {
      console.warn('[FocusSession] persistCompletedSession failed:', e instanceof Error ? e.message : String(e));
    }
  }

  /** 从 DB 恢复今日已完成的会话到内存。DB 不可用时静默降级为空集合。 */
  private loadTodayCompletedSessions(): void {
    try {
      this.ensureTable();
      const db = getDatabase();
      const dayStart = this.dayStartMs();
      const rows = db.prepare(
        'SELECT started_at, ended_at, duration_minutes, elapsed_seconds, goal, distraction_count, completed_fully FROM focus_session_completed WHERE started_at >= ? ORDER BY started_at ASC'
      ).all(dayStart) as Array<{
        started_at: number;
        ended_at: number;
        duration_minutes: number;
        elapsed_seconds: number;
        goal: string;
        distraction_count: number;
        completed_fully: number;
      }>;
      this.completedSessions = rows.map((r) => ({
        startedAt: r.started_at,
        endedAt: r.ended_at,
        durationMinutes: r.duration_minutes,
        elapsedSeconds: r.elapsed_seconds,
        goal: r.goal,
        distractionCount: r.distraction_count,
        completedFully: r.completed_fully === 1,
      }));
      if (this.completedSessions.length > 0) {
        console.log(`[FocusSession] Restored ${this.completedSessions.length} completed session(s) from DB for ${this.currentDay}`);
      }
    } catch (e) {
      console.warn('[FocusSession] loadTodayCompletedSessions failed, starting with empty history:', e instanceof Error ? e.message : String(e));
    }
  }

  private startTicking(): void {
    this.stopTicking();
    this.tickInterval = setInterval(() => this.tick(), 1000);
  }

  private stopTicking(): void {
    if (this.tickInterval !== null) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
  }

  private tick(): void {
    if (this.status !== 'active') {
      return;
    }

    this.elapsedSeconds++;

    const remaining = this.getRemainingSeconds();

    if (remaining <= 0) {
      this.stopTicking();
      this.finalizeSession('completed');
      return;
    }

    this.emit('session-tick', this.getState());
  }

  private finalizeSession(reason: string): void {
    const completedFully = reason === 'completed';
    this.status = completedFully ? 'completed' : 'idle';

    const record: CompletedSessionRecord = {
      startedAt: this.startedAt!,
      endedAt: Date.now(),
      durationMinutes: this.durationMinutes,
      elapsedSeconds: this.elapsedSeconds,
      goal: this.goal,
      distractionCount: this.distractionCount,
      completedFully,
    };

    this.completedSessions.push(record);
    // 持久化到 DB（additive 新表），失败仅 log 不影响会话流程
    this.persistCompletedSession(record);
    this.emit('session-end', { state: this.getState(), reason });

    // Reset transient fields after emitting so listeners get the final state.
    if (!completedFully) {
      this.resetTransient();
    }
  }

  private resetTransient(): void {
    this.durationMinutes = 0;
    this.elapsedSeconds = 0;
    this.goal = '';
    this.startedAt = null;
    this.distractionCount = 0;
    this.pausedAt = null;
    this.totalPausedMs = 0;
  }

  /**
   * If the calendar day has changed since we last checked, clear the
   * in-memory session history so stats reflect only today.
   */
  private resetDayIfNeeded(): void {
    const today = FocusSession.todayKey();
    if (today !== this.currentDay) {
      this.completedSessions = [];
      this.currentDay = today;
    }
  }

  private static todayKey(): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}
