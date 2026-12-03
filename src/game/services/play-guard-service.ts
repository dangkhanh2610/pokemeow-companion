export const DAILY_PLAY_LIMIT = 500;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const COMMAND_MIN_INTERVAL_MS = 1_500;
export const INTERACTION_MIN_INTERVAL_MS = 650;
export const SPAM_WINDOW_MS = 10_000;
export const MAX_COMMANDS_PER_WINDOW = 6;
export const MAX_INTERACTIONS_PER_WINDOW = 10;
export const WARN_THROTTLE_MS = 4_000;
export const STRIKE_WINDOW_MS = 60_000;
export const SPAM_CAPTCHA_STRIKE_THRESHOLD = 4;

/**
 * Returns the YYYY-MM-DD calendar date in Vietnam time (UTC+7).
 */
export function getVietnamDayKey(now: Date = new Date()): string {
  const vnTime = new Date(now.getTime() + VN_OFFSET_MS);
  return vnTime.toISOString().slice(0, 10);
}

/**
 * Returns the UTC Date corresponding to the next 00:00:00 in Vietnam time (UTC+7).
 */
export function getNextVietnamMidnight(now: Date = new Date()): Date {
  const vnTimeMs = now.getTime() + VN_OFFSET_MS;
  const nextVnDayStartMs = (Math.floor(vnTimeMs / DAY_MS) + 1) * DAY_MS;
  return new Date(nextVnDayStartMs - VN_OFFSET_MS);
}

/**
 * Computes effective daily turns used today (resets automatically when the VN date changes).
 */
export function resolveDailyTurnsUsed(
  dailyTurnsUsed: number,
  dailyTurnsDate: string,
  now: Date = new Date(),
): number {
  const todayKey = getVietnamDayKey(now);
  return dailyTurnsDate === todayKey ? Math.max(0, dailyTurnsUsed) : 0;
}

export function formatDailyLimitMessage(resetsAt: Date): string {
  const resetEpoch = Math.floor(resetsAt.getTime() / 1000);
  return (
    `Bạn đã dùng hết **${DAILY_PLAY_LIMIT}/${DAILY_PLAY_LIMIT}** lượt chơi hôm nay! ` +
    `Lượt chơi sẽ làm mới <t:${resetEpoch}:R> (00:00 giờ VN). Bạn vẫn có thể xem \`;box\`, mua đồ \`;s\` hoặc điểm danh \`;dl\`.`
  );
}

// ======================= IN-MEMORY BAN CACHE =======================

export interface ActiveBanInfo {
  readonly until: Date;
  readonly reason: string;
}

const bannedUsersMap = new Map<string, ActiveBanInfo>();

export function syncTrainerBanState(
  userId: string,
  bannedUntil: Date | null | undefined,
  banReason: string | null | undefined,
): void {
  if (bannedUntil && bannedUntil.getTime() > Date.now()) {
    bannedUsersMap.set(userId, {
      until: bannedUntil,
      reason: banReason?.trim() || 'Sử dụng phần mềm thứ 3 / macro tự động trái phép',
    });
  } else {
    bannedUsersMap.delete(userId);
  }
}

export function getActiveBan(userId: string, now: Date = new Date()): ActiveBanInfo | null {
  const entry = bannedUsersMap.get(userId);
  if (!entry) {
    return null;
  }
  if (entry.until.getTime() <= now.getTime()) {
    bannedUsersMap.delete(userId);
    return null;
  }
  return entry;
}

export function formatBanNotice(ban: ActiveBanInfo): string {
  const untilEpoch = Math.floor(ban.until.getTime() / 1000);
  const isLongTerm = ban.until.getTime() - Date.now() > 365 * DAY_MS;
  const durationNote = isLongTerm ? '**Vĩnh viễn**' : `đến <t:${untilEpoch}:F> (<t:${untilEpoch}:R>)`;
  return (
    `Tài khoản của bạn đã bị **khóa quyền chơi PokeNyan** ${durationNote}.\n` +
    `Lý do: **${ban.reason}**.`
  );
}

// ======================= COMMAND SPAM GUARD =======================

export type SpamCheckResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly retryAfterMs: number;
      readonly shouldWarn: boolean;
      readonly triggerCaptcha: boolean;
    };

interface UserSpamState {
  commandTimestamps: number[];
  interactionTimestamps: number[];
  lastCommandAcceptedAtMs: number;
  lastInteractionAcceptedAtMs: number;
  lastWarnedAtMs: number;
  strikeTimestamps: number[];
}

const MAX_SPAM_CACHE_USERS = 5_000;
const STALE_USER_MS = 10 * 60 * 1000;

export class CommandSpamGuard {
  private readonly states = new Map<string, UserSpamState>();

  private getOrCreateState(userId: string, nowMs: number): UserSpamState {
    if (!this.states.has(userId) && this.states.size >= MAX_SPAM_CACHE_USERS) {
      for (const [id, entry] of this.states.entries()) {
        const lastActivity = Math.max(
          entry.lastCommandAcceptedAtMs,
          entry.lastInteractionAcceptedAtMs,
          entry.lastWarnedAtMs,
        );
        if (nowMs - lastActivity > STALE_USER_MS) {
          this.states.delete(id);
        }
      }
      if (this.states.size >= MAX_SPAM_CACHE_USERS) {
        const oldestKey = this.states.keys().next().value;
        if (oldestKey !== undefined) {
          this.states.delete(oldestKey);
        }
      }
    }

    let state = this.states.get(userId);
    if (!state) {
      state = {
        commandTimestamps: [],
        interactionTimestamps: [],
        lastCommandAcceptedAtMs: 0,
        lastInteractionAcceptedAtMs: 0,
        lastWarnedAtMs: 0,
        strikeTimestamps: [],
      };
      this.states.set(userId, state);
    }
    return state;
  }

  public checkAndRecord(
    userId: string,
    kind: 'command' | 'interaction' = 'command',
    nowMs: number = Date.now(),
  ): SpamCheckResult {
    const state = this.getOrCreateState(userId, nowMs);
    const minInterval =
      kind === 'command' ? COMMAND_MIN_INTERVAL_MS : INTERACTION_MIN_INTERVAL_MS;
    const maxPerWindow =
      kind === 'command' ? MAX_COMMANDS_PER_WINDOW : MAX_INTERACTIONS_PER_WINDOW;
    const timestamps =
      kind === 'command' ? state.commandTimestamps : state.interactionTimestamps;
    const lastAcceptedAt =
      kind === 'command' ? state.lastCommandAcceptedAtMs : state.lastInteractionAcceptedAtMs;

    const pruned = timestamps.filter((t) => nowMs - t < SPAM_WINDOW_MS);
    if (kind === 'command') {
      state.commandTimestamps = pruned;
    } else {
      state.interactionTimestamps = pruned;
    }

    const intervalElapsed = nowMs - lastAcceptedAt;
    const intervalViolated = lastAcceptedAt > 0 && intervalElapsed < minInterval;
    const windowViolated = pruned.length >= maxPerWindow;

    if (!intervalViolated && !windowViolated) {
      pruned.push(nowMs);
      if (kind === 'command') {
        state.lastCommandAcceptedAtMs = nowMs;
      } else {
        state.lastInteractionAcceptedAtMs = nowMs;
      }
      return { allowed: true };
    }

    let retryAfterMs = intervalViolated ? minInterval - intervalElapsed : 0;
    if (windowViolated && pruned.length > 0) {
      const oldestInWindow = pruned[0]!;
      retryAfterMs = Math.max(retryAfterMs, oldestInWindow + SPAM_WINDOW_MS - nowMs);
    }
    retryAfterMs = Math.max(250, retryAfterMs);

    state.strikeTimestamps = state.strikeTimestamps.filter((t) => nowMs - t < STRIKE_WINDOW_MS);
    state.strikeTimestamps.push(nowMs);

    if (state.strikeTimestamps.length >= SPAM_CAPTCHA_STRIKE_THRESHOLD) {
      state.strikeTimestamps = [];
      state.lastWarnedAtMs = nowMs;
      return {
        allowed: false,
        retryAfterMs,
        shouldWarn: true,
        triggerCaptcha: true,
      };
    }

    const shouldWarn = nowMs - state.lastWarnedAtMs >= WARN_THROTTLE_MS;
    if (shouldWarn) {
      state.lastWarnedAtMs = nowMs;
    }

    return {
      allowed: false,
      retryAfterMs,
      shouldWarn,
      triggerCaptcha: false,
    };
  }

  public resetUser(userId: string): void {
    this.states.delete(userId);
  }
}

export const commandSpamGuard = new CommandSpamGuard();

// ======================= BEHAVIORAL ANTI-CHEAT TRACKER =======================

export interface UserTelemetrySnapshot {
  readonly userId: string;
  readonly suspicionScore: number;
  readonly isSuspicious: boolean;
  readonly avgReactionMs: number | null;
  readonly reactionStdDevMs: number | null;
  readonly spawnIntervalStdDevMs: number | null;
  readonly sampleCount: number;
  readonly trapHits: number;
  readonly forcedCaptchas: number;
  readonly lastActivityMs: number;
}

interface TelemetryState {
  spawnTimestamps: number[];
  reactionSamplesMs: number[];
  suspicionScore: number;
  trapHits: number;
  forcedCaptchas: number;
  lastActivityMs: number;
}

function computeMeanAndStdDev(values: readonly number[]): {
  readonly mean: number;
  readonly stdDev: number;
} {
  if (values.length === 0) {
    return { mean: 0, stdDev: 0 };
  }
  const mean = values.reduce((acc, v) => acc + v, 0) / values.length;
  const variance =
    values.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / values.length;
  return { mean: Math.round(mean), stdDev: Math.round(Math.sqrt(variance)) };
}

export class AntiCheatTracker {
  private readonly telemetry = new Map<string, TelemetryState>();

  private getState(userId: string, nowMs: number): TelemetryState {
    if (!this.telemetry.has(userId) && this.telemetry.size >= MAX_SPAM_CACHE_USERS) {
      const oldestKey = this.telemetry.keys().next().value;
      if (oldestKey !== undefined) {
        this.telemetry.delete(oldestKey);
      }
    }
    let st = this.telemetry.get(userId);
    if (!st) {
      st = {
        spawnTimestamps: [],
        reactionSamplesMs: [],
        suspicionScore: 0,
        trapHits: 0,
        forcedCaptchas: 0,
        lastActivityMs: nowMs,
      };
      this.telemetry.set(userId, st);
      return st;
    }

    const idleMs = Math.max(0, nowMs - st.lastActivityMs);
    if (idleMs >= 5 * 60_000 && st.suspicionScore > 0) {
      const decaySteps = Math.floor(idleMs / (5 * 60_000));
      st.suspicionScore = Math.max(0, st.suspicionScore - decaySteps * 10);
    }
    st.lastActivityMs = nowMs;
    return st;
  }

  public recordSpawn(
    userId: string,
    nowMs: number = Date.now(),
  ): { readonly forceCaptcha: boolean; readonly score: number } {
    const st = this.getState(userId, nowMs);
    st.spawnTimestamps.push(nowMs);
    if (st.spawnTimestamps.length > 10) {
      st.spawnTimestamps.shift();
    }

    if (st.spawnTimestamps.length >= 8) {
      const intervals: number[] = [];
      for (let i = 1; i < st.spawnTimestamps.length; i += 1) {
        const dt = st.spawnTimestamps[i]! - st.spawnTimestamps[i - 1]!;
        if (dt > 0 && dt < 45_000) {
          intervals.push(dt);
        }
      }
      if (intervals.length >= 7) {
        const { stdDev } = computeMeanAndStdDev(intervals);
        if (stdDev < 180) {
          st.suspicionScore += 55;
          st.spawnTimestamps = st.spawnTimestamps.slice(-3);
        }
      }
    }

    if (st.suspicionScore >= 70) {
      st.forcedCaptchas += 1;
      st.suspicionScore = 40;
      return { forceCaptcha: true, score: st.suspicionScore };
    }
    return { forceCaptcha: false, score: st.suspicionScore };
  }

  public recordCatchClick(
    userId: string,
    reactionMs: number,
    nowMs: number = Date.now(),
  ): { readonly forceCaptcha: boolean; readonly score: number } {
    const st = this.getState(userId, nowMs);
    const clampedReaction = Math.max(0, reactionMs);

    if (clampedReaction < 260) {
      st.suspicionScore += 65;
    } else if (clampedReaction < 420) {
      st.suspicionScore += 25;
    }

    if (clampedReaction < 15_000) {
      st.reactionSamplesMs.push(clampedReaction);
      if (st.reactionSamplesMs.length > 8) {
        st.reactionSamplesMs.shift();
      }
    }

    if (st.reactionSamplesMs.length >= 6) {
      const { stdDev } = computeMeanAndStdDev(st.reactionSamplesMs);
      if (stdDev < 110) {
        st.suspicionScore += 50;
        st.reactionSamplesMs = st.reactionSamplesMs.slice(-2);
      }
    }

    if (st.suspicionScore >= 70) {
      st.forcedCaptchas += 1;
      st.suspicionScore = 40;
      return { forceCaptcha: true, score: st.suspicionScore };
    }
    return { forceCaptcha: false, score: st.suspicionScore };
  }

  public recordTrapHit(userId: string, nowMs: number = Date.now()): number {
    const st = this.getState(userId, nowMs);
    st.trapHits += 1;
    st.forcedCaptchas += 1;
    st.suspicionScore = Math.min(200, st.suspicionScore + 100);
    return st.suspicionScore;
  }

  public isSuspicious(userId: string, nowMs: number = Date.now()): boolean {
    const raw = this.telemetry.get(userId);
    if (!raw) {
      return false;
    }
    const idleMs = Math.max(0, nowMs - raw.lastActivityMs);
    const decayed =
      idleMs >= 5 * 60_000
        ? Math.max(0, raw.suspicionScore - Math.floor(idleMs / (5 * 60_000)) * 10)
        : raw.suspicionScore;
    return decayed >= 35;
  }

  public onCaptchaSolved(userId: string): void {
    const raw = this.telemetry.get(userId);
    if (raw) {
      raw.suspicionScore = Math.floor(raw.suspicionScore * 0.5);
    }
  }

  public getTelemetry(userId: string): UserTelemetrySnapshot {
    const raw = this.telemetry.get(userId);
    if (!raw) {
      return {
        userId,
        suspicionScore: 0,
        isSuspicious: false,
        avgReactionMs: null,
        reactionStdDevMs: null,
        spawnIntervalStdDevMs: null,
        sampleCount: 0,
        trapHits: 0,
        forcedCaptchas: 0,
        lastActivityMs: 0,
      };
    }

    const reactStats =
      raw.reactionSamplesMs.length > 0 ? computeMeanAndStdDev(raw.reactionSamplesMs) : null;

    const spawnIntervals: number[] = [];
    for (let i = 1; i < raw.spawnTimestamps.length; i += 1) {
      const dt = raw.spawnTimestamps[i]! - raw.spawnTimestamps[i - 1]!;
      if (dt > 0 && dt < 45_000) {
        spawnIntervals.push(dt);
      }
    }
    const spawnStats = spawnIntervals.length >= 2 ? computeMeanAndStdDev(spawnIntervals) : null;

    return {
      userId,
      suspicionScore: raw.suspicionScore,
      isSuspicious: this.isSuspicious(userId),
      avgReactionMs: reactStats ? reactStats.mean : null,
      reactionStdDevMs: reactStats ? reactStats.stdDev : null,
      spawnIntervalStdDevMs: spawnStats ? spawnStats.stdDev : null,
      sampleCount: raw.reactionSamplesMs.length,
      trapHits: raw.trapHits,
      forcedCaptchas: raw.forcedCaptchas,
      lastActivityMs: raw.lastActivityMs,
    };
  }

  public getTopSuspects(limit = 10): readonly UserTelemetrySnapshot[] {
    const snapshots: UserTelemetrySnapshot[] = [];
    for (const userId of this.telemetry.keys()) {
      const snap = this.getTelemetry(userId);
      if (snap.suspicionScore > 0 || snap.trapHits > 0 || snap.forcedCaptchas > 0) {
        snapshots.push(snap);
      }
    }
    snapshots.sort(
      (a, b) =>
        b.suspicionScore - a.suspicionScore ||
        b.trapHits - a.trapHits ||
        b.forcedCaptchas - a.forcedCaptchas,
    );
    return snapshots.slice(0, limit);
  }
}

export const antiCheatTracker = new AntiCheatTracker();
