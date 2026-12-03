import { getPrismaClient, withDbRetry } from '@/lib/prisma';
import { captchaService, type CaptchaView } from './captcha-service';
import {
  antiCheatTracker,
  DAILY_PLAY_LIMIT,
  resolveDailyTurnsUsed,
  syncTrainerBanState,
  type UserTelemetrySnapshot,
} from './play-guard-service';

export interface SuspectInspectionView {
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  readonly level: number;
  readonly totalCatches: number;
  readonly dailyTurnsUsed: number;
  readonly dailyTurnsLimit: number;
  readonly captchaFailStreak: number;
  readonly bannedUntil: Date | null;
  readonly banReason: string | null;
  readonly hasActiveCaptcha: boolean;
  readonly captchaPenaltyUntil: Date | null;
  readonly telemetry: UserTelemetrySnapshot;
}

export interface SuspectListItem {
  readonly userId: string;
  readonly displayName: string;
  readonly username: string;
  readonly suspicionScore: number;
  readonly avgReactionMs: number | null;
  readonly reactionStdDevMs: number | null;
  readonly trapHits: number;
  readonly captchaFailStreak: number;
  readonly bannedUntil: Date | null;
}

function normalizeQueryId(raw: string): string | null {
  const trimmed = raw.trim();
  const mentionMatch = /^<@!?(\d+)>$/.exec(trimmed);
  if (mentionMatch?.[1]) {
    return mentionMatch[1];
  }
  if (/^\d{15,22}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export class AdminAnticheatService {
  public async findTrainerByQuery(rawQuery: string): Promise<{
    readonly userId: string;
    readonly username: string;
    readonly displayName: string;
    readonly avatarUrl: string;
    readonly level: number;
    readonly totalCatches: number;
    readonly dailyTurnsUsed: number;
    readonly dailyTurnsDate: string;
    readonly captchaFailStreak: number;
    readonly bannedUntil: Date | null;
    readonly banReason: string | null;
  } | null> {
    const q = rawQuery.trim();
    if (!q) {
      return null;
    }

    const prisma = getPrismaClient();
    const directId = normalizeQueryId(q);

    if (directId) {
      return withDbRetry(() =>
        prisma.trainer.findUnique({
          where: { userId: directId },
          select: {
            userId: true,
            username: true,
            displayName: true,
            avatarUrl: true,
            level: true,
            totalCatches: true,
            dailyTurnsUsed: true,
            dailyTurnsDate: true,
            captchaFailStreak: true,
            bannedUntil: true,
            banReason: true,
          },
        }),
      );
    }

    const exactMatch = await withDbRetry(() =>
      prisma.trainer.findFirst({
        where: {
          OR: [
            { username: { equals: q, mode: 'insensitive' } },
            { displayName: { equals: q, mode: 'insensitive' } },
          ],
        },
        orderBy: { updatedAt: 'desc' },
        select: {
          userId: true,
          username: true,
          displayName: true,
          avatarUrl: true,
          level: true,
          totalCatches: true,
          dailyTurnsUsed: true,
          dailyTurnsDate: true,
          captchaFailStreak: true,
          bannedUntil: true,
          banReason: true,
        },
      }),
    );

    if (exactMatch) {
      return exactMatch;
    }

    return withDbRetry(() =>
      prisma.trainer.findFirst({
        where: {
          OR: [
            { username: { contains: q, mode: 'insensitive' } },
            { displayName: { contains: q, mode: 'insensitive' } },
          ],
        },
        orderBy: { updatedAt: 'desc' },
        select: {
          userId: true,
          username: true,
          displayName: true,
          avatarUrl: true,
          level: true,
          totalCatches: true,
          dailyTurnsUsed: true,
          dailyTurnsDate: true,
          captchaFailStreak: true,
          bannedUntil: true,
          banReason: true,
        },
      }),
    );
  }

  public async inspectTrainerSecurity(rawQuery: string): Promise<SuspectInspectionView | null> {
    const trainer = await this.findTrainerByQuery(rawQuery);
    if (!trainer) {
      return null;
    }

    const prisma = getPrismaClient();
    const challenge = await withDbRetry(() =>
      prisma.captchaChallenge.findUnique({
        where: { userId: trainer.userId },
        select: { penaltyUntil: true },
      }),
    );

    const telemetry = antiCheatTracker.getTelemetry(trainer.userId);
    return {
      userId: trainer.userId,
      username: trainer.username,
      displayName: trainer.displayName || trainer.username,
      level: trainer.level,
      totalCatches: trainer.totalCatches,
      dailyTurnsUsed: resolveDailyTurnsUsed(trainer.dailyTurnsUsed, trainer.dailyTurnsDate),
      dailyTurnsLimit: DAILY_PLAY_LIMIT,
      captchaFailStreak: trainer.captchaFailStreak,
      bannedUntil:
        trainer.bannedUntil && trainer.bannedUntil.getTime() > Date.now()
          ? trainer.bannedUntil
          : null,
      banReason: trainer.banReason,
      hasActiveCaptcha: Boolean(challenge),
      captchaPenaltyUntil:
        challenge?.penaltyUntil && challenge.penaltyUntil.getTime() > Date.now()
          ? challenge.penaltyUntil
          : null,
      telemetry,
    };
  }

  public async listSuspects(limit = 10): Promise<readonly SuspectListItem[]> {
    const liveSuspects = antiCheatTracker.getTopSuspects(limit);
    const liveIds = liveSuspects.map((s) => s.userId);
    const now = new Date();
    const prisma = getPrismaClient();

    const dbFlagged = await withDbRetry(() =>
      prisma.trainer.findMany({
        where: {
          OR: [
            ...(liveIds.length > 0 ? [{ userId: { in: liveIds } }] : []),
            { captchaFailStreak: { gt: 0 } },
            { bannedUntil: { gt: now } },
          ],
        },
        take: 25,
        orderBy: [{ captchaFailStreak: 'desc' }, { updatedAt: 'desc' }],
        select: {
          userId: true,
          username: true,
          displayName: true,
          captchaFailStreak: true,
          bannedUntil: true,
        },
      }),
    );

    const merged = new Map<string, SuspectListItem>();
    for (const row of dbFlagged) {
      const tel = antiCheatTracker.getTelemetry(row.userId);
      merged.set(row.userId, {
        userId: row.userId,
        displayName: row.displayName || row.username,
        username: row.username,
        suspicionScore: tel.suspicionScore,
        avgReactionMs: tel.avgReactionMs,
        reactionStdDevMs: tel.reactionStdDevMs,
        trapHits: tel.trapHits,
        captchaFailStreak: row.captchaFailStreak,
        bannedUntil:
          row.bannedUntil && row.bannedUntil.getTime() > now.getTime() ? row.bannedUntil : null,
      });
    }

    return [...merged.values()]
      .sort(
        (a, b) =>
          b.suspicionScore - a.suspicionScore ||
          b.trapHits - a.trapHits ||
          b.captchaFailStreak - a.captchaFailStreak,
      )
      .slice(0, limit);
  }

  public async forceCaptchaByQuery(
    rawQuery: string,
  ): Promise<
    | { readonly ok: true; readonly targetName: string; readonly userId: string; readonly captcha: CaptchaView }
    | { readonly ok: false; readonly message: string }
  > {
    const trainer = await this.findTrainerByQuery(rawQuery);
    if (!trainer) {
      return {
        ok: false,
        message: `Không tìm thấy người chơi nào khớp với \`${rawQuery}\`.`,
      };
    }

    const captcha = await captchaService.forceTriggerChallenge(
      {
        userId: trainer.userId,
        username: trainer.username,
        displayName: trainer.displayName || trainer.username,
        avatarUrl: trainer.avatarUrl,
      },
      'ADMIN',
    );

    return {
      ok: true,
      targetName: trainer.displayName || trainer.username,
      userId: trainer.userId,
      captcha,
    };
  }

  public async banTrainerByQuery(
    rawQuery: string,
    durationHours: number | 'perm',
    reason: string,
  ): Promise<
    | {
        readonly ok: true;
        readonly userId: string;
        readonly targetName: string;
        readonly bannedUntil: Date;
        readonly reason: string;
      }
    | { readonly ok: false; readonly message: string }
  > {
    const trainer = await this.findTrainerByQuery(rawQuery);
    if (!trainer) {
      return {
        ok: false,
        message: `Không tìm thấy người chơi nào khớp với \`${rawQuery}\`.`,
      };
    }

    const cleanReason =
      reason.trim() || 'Sử dụng tool / macro tự động bắt Pokémon trái phép';
    const ms =
      durationHours === 'perm'
        ? 10 * 365 * 24 * 60 * 60 * 1000
        : Math.max(0.1, durationHours) * 60 * 60 * 1000;
    const bannedUntil = new Date(Date.now() + ms);

    const prisma = getPrismaClient();
    await withDbRetry(() =>
      prisma.$transaction([
        prisma.trainer.update({
          where: { userId: trainer.userId },
          data: {
            bannedUntil,
            banReason: cleanReason,
          },
        }),
        prisma.activeEncounter.updateMany({
          where: { userId: trainer.userId, status: 'OPEN' },
          data: { status: 'EXPIRED' },
        }),
        prisma.fishingEncounter.updateMany({
          where: { userId: trainer.userId, status: { in: ['BITING', 'HOOKED'] } },
          data: { status: 'EXPIRED' },
        }),
      ]),
    );

    syncTrainerBanState(trainer.userId, bannedUntil, cleanReason);

    return {
      ok: true,
      userId: trainer.userId,
      targetName: trainer.displayName || trainer.username,
      bannedUntil,
      reason: cleanReason,
    };
  }

  public async unbanTrainerByQuery(
    rawQuery: string,
  ): Promise<
    | { readonly ok: true; readonly userId: string; readonly targetName: string }
    | { readonly ok: false; readonly message: string }
  > {
    const trainer = await this.findTrainerByQuery(rawQuery);
    if (!trainer) {
      return {
        ok: false,
        message: `Không tìm thấy người chơi nào khớp với \`${rawQuery}\`.`,
      };
    }

    const prisma = getPrismaClient();
    await withDbRetry(() =>
      prisma.$transaction([
        prisma.trainer.update({
          where: { userId: trainer.userId },
          data: {
            bannedUntil: null,
            banReason: null,
            captchaFailStreak: 0,
            actionsSinceVerify: 0,
          },
        }),
        prisma.captchaChallenge.deleteMany({
          where: { userId: trainer.userId },
        }),
      ]),
    );

    syncTrainerBanState(trainer.userId, null, null);

    return {
      ok: true,
      userId: trainer.userId,
      targetName: trainer.displayName || trainer.username,
    };
  }
}

export const adminAnticheatService = new AdminAnticheatService();
