import { EventEmitter } from 'events';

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
