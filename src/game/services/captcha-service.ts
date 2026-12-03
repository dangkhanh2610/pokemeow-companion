import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { getPrismaClient, withDbRetry } from '@/lib/prisma';
import { antiCheatTracker, commandSpamGuard } from './play-guard-service';
import { trainerService, type TrainerIdentityInput } from './trainer-service';

const CAPTCHA_MIN_THRESHOLD = 45;
const CAPTCHA_MAX_THRESHOLD = 65;
const SUSPICIOUS_MIN_THRESHOLD = 12;
const SUSPICIOUS_MAX_THRESHOLD = 22;

const CAPTCHA_MAX_ATTEMPTS = 3;
export const CAPTCHA_TTL_MS = 90_000;
export const CAPTCHA_MAX_REROLLS = 2;
export const CAPTCHA_CODE_LENGTH = 4;
export const CAPTCHA_REWARD_COINS = 1000;
export const CAPTCHA_REWARD_BALLS = 2;

export type CaptchaMode = 'BALL_COUNT' | 'COLOR_MATH' | 'SELECTIVE_COLOR';
export type CaptchaTriggerReason = 'PERIODIC' | 'SPAM' | 'SUSPICIOUS' | 'ADMIN';
export type CaptchaColorKey = 'YELLOW' | 'GREEN' | 'CYAN' | 'PINK';
export type CaptchaBallItemKey =
  | 'pokeball'
  | 'greatball'
  | 'ultraball'
  | 'masterball'
  | 'star';

export const CAPTCHA_COLOR_META: Readonly<
  Record<
    CaptchaColorKey,
    { readonly hex: string; readonly labelVi: string; readonly shapeLabelVi: string }
  >
> = {
  YELLOW: { hex: '#facc15', labelVi: 'MÀU VÀNG', shapeLabelVi: 'Vòng Tròn Vàng' },
  GREEN: { hex: '#4ade80', labelVi: 'MÀU XANH LÁ', shapeLabelVi: 'Ô Vuông Xanh Lá' },
  CYAN: { hex: '#38bdf8', labelVi: 'MÀU XANH DƯƠNG', shapeLabelVi: 'Lục Giác Xanh Dương' },
  PINK: { hex: '#fb7185', labelVi: 'MÀU HỒNG ĐỎ', shapeLabelVi: 'Hình Thoi Hồng Đỏ' },
};

export const CAPTCHA_ITEM_LABELS_VI: Readonly<Record<CaptchaBallItemKey, string>> = {
  pokeball: 'Poké Ball (Đỏ-Trắng)',
  greatball: 'Great Ball (Xanh-Vạch Đỏ)',
  ultraball: 'Ultra Ball (Đen-Chữ H Vàng)',
  masterball: 'Master Ball (Tím-Hồng)',
  star: 'Ngôi Sao Vàng 5 Cánh',
};

export type CaptchaRenderSpec =
  | {
      readonly mode: 'BALL_COUNT';
      readonly targetItem: CaptchaBallItemKey;
      readonly items: readonly {
        readonly kind: CaptchaBallItemKey;
        readonly cellIndex: number;
        readonly rotDeg: number;
        readonly scalePct: number;
        readonly dx: number;
        readonly dy: number;
      }[];
      readonly seed: number;
    }
  | {
      readonly mode: 'COLOR_MATH';
      readonly targetColor: CaptchaColorKey;
      readonly tiles: readonly {
        readonly color: CaptchaColorKey;
        readonly value: number;
        readonly rotDeg: number;
        readonly dy: number;
      }[];
      readonly seed: number;
    }
  | {
      readonly mode: 'SELECTIVE_COLOR';
      readonly targetColor: CaptchaColorKey;
      readonly glyphs: readonly {
        readonly color: CaptchaColorKey;
        readonly char: string;
        readonly rotDeg: number;
        readonly dy: number;
      }[];
      readonly seed: number;
    };

interface StoredCaptchaPayload {
  readonly version: 2;
  readonly mode: CaptchaMode;
  readonly nonce: string;
  readonly expiresAtMs: number;
  readonly rerollsUsed: number;
  readonly triggerReason: CaptchaTriggerReason;
  readonly choices: readonly string[];
  readonly renderSpec: CaptchaRenderSpec;
}

export interface CaptchaView {
  readonly userId: string;
  readonly mode: CaptchaMode;
  readonly nonce: string;
  readonly code: string;
  readonly question: string;
  readonly choices: readonly string[];
  readonly renderSpec: CaptchaRenderSpec;
  readonly attempts: number;
  readonly rerollsLeft: number;
  readonly expiresAtMs: number;
  readonly triggerReason: CaptchaTriggerReason;
  readonly lockedUntil: Date | null;
}

export type VerifyCaptchaOutcome =
  | {
      readonly ok: true;
      readonly correct: true;
      readonly rewardCoins: number;
      readonly rewardPokeballs: number;
      readonly newCoinsBalance: number;
      readonly nextVerifyThreshold: number;
    }
  | {
      readonly ok: true;
      readonly correct: false;
      readonly expiredRotated?: boolean;
      readonly remainingAttempts: number;
      readonly penaltyUntil: Date | null;
      readonly updatedChallenge: CaptchaView;
    }
  | {
      readonly ok: false;
      readonly reason: 'NO_ACTIVE_CAPTCHA' | 'PENALTY_LOCKED';
      readonly message: string;
      readonly penaltyUntil?: Date;
    };

export type RerollCaptchaOutcome =
  | { readonly ok: true; readonly challenge: CaptchaView }
  | { readonly ok: false; readonly message: string };

const pendingCaptchaUsers = new Set<string>();

export function hasPendingCaptchaHint(userId: string): boolean {
  return pendingCaptchaUsers.has(userId);
}

export function calculateCaptchaPenaltyMs(failStreak: number): number {
  if (failStreak <= 1) {
    return 5 * 60_000;
  }
  if (failStreak === 2) {
    return 30 * 60_000;
  }
  if (failStreak === 3) {
    return 2 * 60 * 60_000;
  }
  return 12 * 60 * 60_000;
}

const UNAMBIGUOUS_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ALL_COLORS: readonly CaptchaColorKey[] = ['YELLOW', 'GREEN', 'CYAN', 'PINK'];
const ALL_BALL_ITEMS: readonly CaptchaBallItemKey[] = [
  'pokeball',
  'greatball',
  'ultraball',
  'masterball',
  'star',
];
const ALL_MODES: readonly CaptchaMode[] = ['BALL_COUNT', 'COLOR_MATH', 'SELECTIVE_COLOR'];

function randInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function shuffleArray<T>(input: readonly T[]): T[] {
  const arr = [...input];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

export function generateCaptchaCode(): string {
  let out = '';
  for (let i = 0; i < CAPTCHA_CODE_LENGTH; i += 1) {
    out += UNAMBIGUOUS_CHARS[randInt(0, UNAMBIGUOUS_CHARS.length - 1)]!;
  }
  return out;
}

function createNonce(): string {
  return randomBytes(4).toString('hex');
}

export function buildRandomCaptchaPuzzle(
  triggerReason: CaptchaTriggerReason = 'PERIODIC',
  forcedMode?: CaptchaMode,
  rerollsUsed = 0,
): {
  readonly question: string;
  readonly correctAnswer: string;
  readonly stored: StoredCaptchaPayload;
} {
  const mode = forcedMode ?? ALL_MODES[randInt(0, ALL_MODES.length - 1)]!;
  const nonce = createNonce();
  const expiresAtMs = Date.now() + CAPTCHA_TTL_MS;
  const seed = randInt(10_000, 999_999);

  const prefixNotice =
    triggerReason === 'SPAM' || triggerReason === 'SUSPICIOUS'
      ? '**Cảnh báo chống Auto/Macro:** Hệ thống phát hiện thao tác tự động bất thường!\n'
      : triggerReason === 'ADMIN'
        ? '**Kiểm tra bảo mật từ Quản trị viên:**\n'
        : '';

  if (mode === 'BALL_COUNT') {
    const targetItem = ALL_BALL_ITEMS[randInt(0, ALL_BALL_ITEMS.length - 1)]!;
    const decoyPool = ALL_BALL_ITEMS.filter((k) => k !== targetItem);
    const targetCount = randInt(3, 7);
    const totalCount = 15;
    const cellIndices = shuffleArray(Array.from({ length: 18 }, (_, i) => i)).slice(
      0,
      totalCount,
    );

    const kinds: CaptchaBallItemKey[] = [];
    for (let i = 0; i < targetCount; i += 1) {
      kinds.push(targetItem);
    }
    while (kinds.length < totalCount) {
      kinds.push(decoyPool[randInt(0, decoyPool.length - 1)]!);
    }
    const shuffledKinds = shuffleArray(kinds);

    const items = cellIndices.map((cellIndex, idx) => ({
      kind: shuffledKinds[idx]!,
      cellIndex,
      rotDeg: randInt(-32, 32),
      scalePct: randInt(84, 112),
      dx: randInt(-6, 6),
      dy: randInt(-6, 6),
    }));

    const choices = shuffleArray(['3', '4', '5', '6', '7']);
    const itemLabel = CAPTCHA_ITEM_LABELS_VI[targetItem];
    const question =
      `${prefixNotice}Đếm xem ở **khung bên phải** có bao nhiêu **${itemLabel}** ` +
      `(giống hệt hình **MẪU** ở khung bên trái), rồi bấm nút con số tương ứng!`;

    const renderSpec: CaptchaRenderSpec = {
      mode: 'BALL_COUNT',
      targetItem,
      items,
      seed,
    };

    return {
      question,
      correctAnswer: String(targetCount),
      stored: {
        version: 2,
        mode,
        nonce,
        expiresAtMs,
        rerollsUsed,
        triggerReason,
        choices,
        renderSpec,
      },
    };
  }

  if (mode === 'COLOR_MATH') {
    const targetColor = ALL_COLORS[randInt(0, ALL_COLORS.length - 1)]!;
    const decoyColors = ALL_COLORS.filter((c) => c !== targetColor);
    const a = randInt(11, 38);
    const b = randInt(12, 39);
    const correctSum = a + b;

    const usedNums = new Set<number>([a, b]);
    const pickUniqueNum = (): number => {
      let n = randInt(11, 42);
      while (usedNums.has(n)) {
        n = randInt(11, 45);
      }
      usedNums.add(n);
      return n;
    };

    const d1 = pickUniqueNum();
    const d2 = pickUniqueNum();
    const d3 = pickUniqueNum();

    const rawTiles = shuffleArray([
      { color: targetColor, value: a },
      { color: targetColor, value: b },
      { color: decoyColors[0]!, value: d1 },
      { color: decoyColors[1]!, value: d2 },
      { color: decoyColors[2]!, value: d3 },
    ]).map((tile) => ({
      color: tile.color,
      value: tile.value,
      rotDeg: randInt(-14, 14),
      dy: randInt(-14, 14),
    }));

    const choiceSet = new Set<number>([correctSum]);
    for (const candidate of [a + d1, b + d2, d1 + d2, a + d3, b + d1]) {
      if (choiceSet.size < 5 && candidate > 15 && candidate !== correctSum) {
        choiceSet.add(candidate);
      }
    }
    let stepOffset = 3;
    while (choiceSet.size < 5) {
      const alt = correctSum + (stepOffset % 2 === 0 ? stepOffset : -stepOffset);
      if (alt > 12) {
        choiceSet.add(alt);
      }
      stepOffset += 2;
    }

    const choices = shuffleArray([...choiceSet].map(String));
    const colorMeta = CAPTCHA_COLOR_META[targetColor];
    const question =
      `${prefixNotice}Tìm đúng **2 khung ${colorMeta.shapeLabelVi}** (giống khung **MẪU** bên trái), ` +
      `**cộng 2 số bên trong chúng lại** rồi bấm kết quả đúng bên dưới!`;

    const renderSpec: CaptchaRenderSpec = {
      mode: 'COLOR_MATH',
      targetColor,
      tiles: rawTiles,
      seed,
    };

    return {
      question,
      correctAnswer: String(correctSum),
      stored: {
        version: 2,
        mode,
        nonce,
        expiresAtMs,
        rerollsUsed,
        triggerReason,
        choices,
        renderSpec,
      },
    };
  }

  // SELECTIVE_COLOR
  const targetColor = ALL_COLORS[randInt(0, ALL_COLORS.length - 1)]!;
  const decoyColors = ALL_COLORS.filter((c) => c !== targetColor);
  const targetCode = generateCaptchaCode();
  const decoyChars = [
    UNAMBIGUOUS_CHARS[randInt(0, UNAMBIGUOUS_CHARS.length - 1)]!,
    UNAMBIGUOUS_CHARS[randInt(0, UNAMBIGUOUS_CHARS.length - 1)]!,
    UNAMBIGUOUS_CHARS[randInt(0, UNAMBIGUOUS_CHARS.length - 1)]!,
  ];

  // Pick 4 target positions among 7 slots in left-to-right order
  const targetSlots = new Set<number>(
    shuffleArray([0, 1, 2, 3, 4, 5, 6]).slice(0, CAPTCHA_CODE_LENGTH),
  );
  let tIdx = 0;
  let dIdx = 0;
  const glyphs = Array.from({ length: 7 }, (_, slotIdx) => {
    if (targetSlots.has(slotIdx)) {
      const ch = targetCode[tIdx]!;
      tIdx += 1;
      return {
        color: targetColor,
        char: ch,
        rotDeg: randInt(-18, 18),
        dy: randInt(-11, 11),
      };
    }
    const ch = decoyChars[dIdx]!;
    const col = decoyColors[dIdx % decoyColors.length]!;
    dIdx += 1;
    return {
      color: col,
      char: ch,
      rotDeg: randInt(-22, 22),
      dy: randInt(-13, 13),
    };
  });

  const colorMeta = CAPTCHA_COLOR_META[targetColor];
  const question =
    `${prefixNotice}Bấm nút **Nhập Đáp Án** rồi gõ đúng **4 ký tự nằm trong ${colorMeta.shapeLabelVi}** ` +
    `(giống khung **MẪU** bên trái) theo thứ tự từ trái sang phải!`;

  const renderSpec: CaptchaRenderSpec = {
    mode: 'SELECTIVE_COLOR',
    targetColor,
    glyphs,
    seed,
  };

  return {
    question,
    correctAnswer: targetCode,
    stored: {
      version: 2,
      mode: 'SELECTIVE_COLOR',
      nonce,
      expiresAtMs,
      rerollsUsed,
      triggerReason,
      choices: [],
      renderSpec,
    },
  };
}

function isObjectRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function parseStoredPayload(json: Prisma.JsonValue): StoredCaptchaPayload | null {
  if (!isObjectRecord(json) || json['version'] !== 2) {
    return null;
  }
  const mode = json['mode'];
  const nonce = json['nonce'];
  const expiresAtMs = json['expiresAtMs'];
  const rerollsUsed = json['rerollsUsed'];
  const triggerReason = json['triggerReason'];
  const choicesRaw = json['choices'];
  const renderSpec = json['renderSpec'];

  if (
    (mode !== 'BALL_COUNT' && mode !== 'COLOR_MATH' && mode !== 'SELECTIVE_COLOR') ||
    typeof nonce !== 'string' ||
    nonce.length < 4 ||
    typeof expiresAtMs !== 'number' ||
    typeof rerollsUsed !== 'number' ||
    (triggerReason !== 'PERIODIC' &&
      triggerReason !== 'SPAM' &&
      triggerReason !== 'SUSPICIOUS' &&
      triggerReason !== 'ADMIN') ||
    !Array.isArray(choicesRaw) ||
    !isObjectRecord(renderSpec)
  ) {
    return null;
  }

  return {
    version: 2,
    mode,
    nonce,
    expiresAtMs,
    rerollsUsed,
    triggerReason,
    choices: choicesRaw.filter((c): c is string => typeof c === 'string'),
    renderSpec: renderSpec as unknown as CaptchaRenderSpec,
  };
}

function toStoredJson(stored: StoredCaptchaPayload): Prisma.InputJsonObject {
  return JSON.parse(JSON.stringify(stored)) as Prisma.InputJsonObject;
}

function toCaptchaView(
  row: {
    readonly userId: string;
    readonly question: string;
    readonly correctAnswer: string;
    readonly attempts: number;
    readonly penaltyUntil: Date | null;
  },
  stored: StoredCaptchaPayload,
): CaptchaView {
  return {
    userId: row.userId,
    mode: stored.mode,
    nonce: stored.nonce,
    code: row.correctAnswer,
    question: row.question,
    choices: stored.choices,
    renderSpec: stored.renderSpec,
    attempts: row.attempts,
    rerollsLeft: Math.max(0, CAPTCHA_MAX_REROLLS - stored.rerollsUsed),
    expiresAtMs: stored.expiresAtMs,
    triggerReason: stored.triggerReason,
    lockedUntil: row.penaltyUntil,
  };
}

export function rollNextCaptchaThreshold(suspicious = false): number {
  const min = suspicious ? SUSPICIOUS_MIN_THRESHOLD : CAPTCHA_MIN_THRESHOLD;
  const max = suspicious ? SUSPICIOUS_MAX_THRESHOLD : CAPTCHA_MAX_THRESHOLD;
  return min + Math.floor(Math.random() * (max - min + 1));
}

export class CaptchaService {
  private async refreshChallengeRow(
    userId: string,
    triggerReason: CaptchaTriggerReason,
    attempts: number,
    penaltyUntil: Date | null,
    rerollsUsed = 0,
  ): Promise<CaptchaView> {
    const prisma = getPrismaClient();
    const next = buildRandomCaptchaPuzzle(triggerReason, undefined, rerollsUsed);
    const saved = await withDbRetry(() =>
      prisma.captchaChallenge.upsert({
        where: { userId },
        update: {
          speciesId: 0,
          question: next.question,
          correctAnswer: next.correctAnswer,
          optionsJson: toStoredJson(next.stored),
          attempts,
          penaltyUntil,
        },
        create: {
          userId,
          speciesId: 0,
          question: next.question,
          correctAnswer: next.correctAnswer,
          optionsJson: toStoredJson(next.stored),
          attempts,
          penaltyUntil,
        },
      }),
    );
    pendingCaptchaUsers.add(userId);
    return toCaptchaView(saved, next.stored);
  }

  public async getActiveChallenge(userId: string): Promise<CaptchaView | null> {
    const prisma = getPrismaClient();
    const row = await withDbRetry(() =>
      prisma.captchaChallenge.findUnique({ where: { userId } }),
    );
    if (!row) {
      pendingCaptchaUsers.delete(userId);
      return null;
    }

    pendingCaptchaUsers.add(userId);
    const parsed = parseStoredPayload(row.optionsJson);
    const isExpired = parsed ? Date.now() > parsed.expiresAtMs : true;

    if (!parsed || isExpired) {
      return this.refreshChallengeRow(
        userId,
        parsed?.triggerReason ?? 'PERIODIC',
        row.attempts,
        row.penaltyUntil,
        parsed?.rerollsUsed ?? 0,
      );
    }

    return toCaptchaView(row, parsed);
  }

  public async checkSpawnGate(userId: string): Promise<CaptchaView | null> {
    const prisma = getPrismaClient();
    const [trainer, existing] = await withDbRetry(() =>
      Promise.all([
        prisma.trainer.findUnique({
          where: { userId },
          select: { actionsSinceVerify: true, nextVerifyThreshold: true },
        }),
        prisma.captchaChallenge.findUnique({ where: { userId } }),
      ]),
    );

    if (existing) {
      pendingCaptchaUsers.add(userId);
      const parsed = parseStoredPayload(existing.optionsJson);
      if (!parsed || Date.now() > parsed.expiresAtMs) {
        return this.refreshChallengeRow(
          userId,
          parsed?.triggerReason ?? 'PERIODIC',
          existing.attempts,
          existing.penaltyUntil,
          parsed?.rerollsUsed ?? 0,
        );
      }
      return toCaptchaView(existing, parsed);
    }

    if (!trainer || trainer.actionsSinceVerify < trainer.nextVerifyThreshold) {
      pendingCaptchaUsers.delete(userId);
      return null;
    }

    return this.refreshChallengeRow(userId, 'PERIODIC', 0, null, 0);
  }

  public async forceTriggerChallenge(
    userMeta: TrainerIdentityInput,
    reason: CaptchaTriggerReason = 'SPAM',
  ): Promise<CaptchaView> {
    await trainerService.ensureTrainer(userMeta);
    const prisma = getPrismaClient();
    const existing = await withDbRetry(() =>
      prisma.captchaChallenge.findUnique({ where: { userId: userMeta.userId } }),
    );

    if (existing) {
      const parsed = parseStoredPayload(existing.optionsJson);
      if (parsed && Date.now() <= parsed.expiresAtMs) {
        pendingCaptchaUsers.add(userMeta.userId);
        return toCaptchaView(existing, parsed);
      }
      return this.refreshChallengeRow(
        userMeta.userId,
        reason,
        existing.attempts,
        existing.penaltyUntil,
        parsed?.rerollsUsed ?? 0,
      );
    }

    return this.refreshChallengeRow(userMeta.userId, reason, 0, null, 0);
  }

  public async rerollChallenge(
    userId: string,
    nonce: string,
  ): Promise<RerollCaptchaOutcome> {
    const prisma = getPrismaClient();
    const row = await withDbRetry(() =>
      prisma.captchaChallenge.findUnique({ where: { userId } }),
    );
    if (!row) {
      pendingCaptchaUsers.delete(userId);
      return { ok: false, message: 'Bạn hiện không có yêu cầu xác minh nào.' };
    }

    const now = new Date();
    if (row.penaltyUntil && row.penaltyUntil > now) {
      const sec = Math.ceil((row.penaltyUntil.getTime() - now.getTime()) / 1000);
      return {
        ok: false,
        message: `Tài khoản đang tạm khóa xác minh trong **${sec} giây** nữa.`,
      };
    }

    const parsed = parseStoredPayload(row.optionsJson);
    if (!parsed || parsed.nonce !== nonce) {
      const rotated = await this.refreshChallengeRow(
        userId,
        parsed?.triggerReason ?? 'PERIODIC',
        row.attempts,
        row.penaltyUntil,
        parsed?.rerollsUsed ?? 0,
      );
      return { ok: true, challenge: rotated };
    }

    if (parsed.rerollsUsed >= CAPTCHA_MAX_REROLLS) {
      return {
        ok: false,
        message: `Bạn đã dùng hết **${CAPTCHA_MAX_REROLLS}/${CAPTCHA_MAX_REROLLS}** lượt đổi câu cho lần kiểm tra này!`,
      };
    }

    const updated = await this.refreshChallengeRow(
      userId,
      parsed.triggerReason,
      row.attempts,
      row.penaltyUntil,
      parsed.rerollsUsed + 1,
    );
    return { ok: true, challenge: updated };
  }

  public async verifyChallenge(
    userMeta: TrainerIdentityInput,
    rawAnswer: string,
    nonce: string,
    idempotencyKey: string,
  ): Promise<VerifyCaptchaOutcome> {
    await trainerService.ensureTrainer(userMeta);
    const prisma = getPrismaClient();
    const normalized = rawAnswer.replace(/\s+/g, '').toUpperCase();

    const outcome = await withDbRetry(() =>
      prisma.$transaction(async (tx) => {
        const existingTx = await tx.economyTransaction.findUnique({
          where: { idempotencyKey },
        });
        if (existingTx) {
          const trainer = await tx.trainer.findUniqueOrThrow({
            where: { userId: userMeta.userId },
          });
          return {
            ok: true,
            correct: true,
            rewardCoins: existingTx.coinsDelta,
            rewardPokeballs: existingTx.coinsDelta > 0 ? CAPTCHA_REWARD_BALLS : 0,
            newCoinsBalance: trainer.coins,
            nextVerifyThreshold: trainer.nextVerifyThreshold,
          } satisfies VerifyCaptchaOutcome;
        }

        const challenge = await tx.captchaChallenge.findUnique({
          where: { userId: userMeta.userId },
        });

        if (!challenge) {
          return {
            ok: false,
            reason: 'NO_ACTIVE_CAPTCHA',
            message:
              'Bạn hiện không có yêu cầu xác minh nào. Cứ tiếp tục bắt Pokémon bình thường nhé!',
          } satisfies VerifyCaptchaOutcome;
        }

        const now = new Date();
        if (challenge.penaltyUntil && challenge.penaltyUntil > now) {
          const sec = Math.ceil((challenge.penaltyUntil.getTime() - now.getTime()) / 1000);
          return {
            ok: false,
            reason: 'PENALTY_LOCKED',
            penaltyUntil: challenge.penaltyUntil,
            message: `Bạn đã chọn sai quá 3 lần nên bị khóa xác minh trong **${sec} giây** nữa.`,
          } satisfies VerifyCaptchaOutcome;
        }

        const parsed = parseStoredPayload(challenge.optionsJson);
        const isExpiredOrStale =
          !parsed || parsed.nonce !== nonce || now.getTime() > parsed.expiresAtMs;

        if (isExpiredOrStale) {
          const rotated = buildRandomCaptchaPuzzle(
            parsed?.triggerReason ?? 'PERIODIC',
            undefined,
            parsed?.rerollsUsed ?? 0,
          );
          const updated = await tx.captchaChallenge.update({
            where: { userId: userMeta.userId },
            data: {
              question: rotated.question,
              correctAnswer: rotated.correctAnswer,
              optionsJson: toStoredJson(rotated.stored),
            },
          });
          return {
            ok: true,
            correct: false,
            expiredRotated: true,
            remainingAttempts: Math.max(1, CAPTCHA_MAX_ATTEMPTS - challenge.attempts),
            penaltyUntil: null,
            updatedChallenge: toCaptchaView(updated, rotated.stored),
          } satisfies VerifyCaptchaOutcome;
        }

        const isCorrect =
          normalized.length > 0 && normalized === challenge.correctAnswer.toUpperCase();

        if (isCorrect) {
          const trainer = await tx.trainer.findUniqueOrThrow({
            where: { userId: userMeta.userId },
          });
          const isPeriodic = parsed.triggerReason === 'PERIODIC';
          const grantCoins = isPeriodic ? CAPTCHA_REWARD_COINS : 0;
          const grantBalls = isPeriodic ? CAPTCHA_REWARD_BALLS : 0;
          const nextThreshold = rollNextCaptchaThreshold(!isPeriodic);
          const nextFailStreak = isPeriodic
            ? Math.max(0, trainer.captchaFailStreak - 1)
            : trainer.captchaFailStreak;

          await tx.captchaChallenge.delete({ where: { userId: userMeta.userId } });

          const updatedTrainer = await tx.trainer.update({
            where: { userId: userMeta.userId },
            data: {
              actionsSinceVerify: 0,
              nextVerifyThreshold: nextThreshold,
              captchaFailStreak: nextFailStreak,
              ...(grantCoins > 0 ? { coins: { increment: grantCoins } } : {}),
            },
          });

          if (grantBalls > 0) {
            await tx.inventoryItem.upsert({
              where: {
                userId_itemId: { userId: userMeta.userId, itemId: 'pokeball' },
              },
              update: { quantity: { increment: grantBalls } },
              create: {
                userId: userMeta.userId,
                itemId: 'pokeball',
                quantity: grantBalls,
              },
            });
          }

          const meta: Prisma.InputJsonObject = {
            mode: parsed.mode,
            triggerReason: parsed.triggerReason,
            pokeball: grantBalls,
          };

          await tx.economyTransaction.create({
            data: {
              idempotencyKey,
              userId: userMeta.userId,
              type: 'CAPTCHA_REWARD',
              coinsDelta: grantCoins,
              metadata: meta,
            },
          });

          return {
            ok: true,
            correct: true,
            rewardCoins: grantCoins,
            rewardPokeballs: grantBalls,
            newCoinsBalance: updatedTrainer.coins,
            nextVerifyThreshold: nextThreshold,
          } satisfies VerifyCaptchaOutcome;
        }

        // Wrong answer -> ALWAYS rotate puzzle & nonce immediately so bots cannot eliminate choices!
        const nextAttempts = challenge.attempts + 1;
        if (nextAttempts >= CAPTCHA_MAX_ATTEMPTS) {
          const updatedTrainer = await tx.trainer.update({
            where: { userId: userMeta.userId },
            data: { captchaFailStreak: { increment: 1 } },
            select: { captchaFailStreak: true },
          });
          const penaltyMs = calculateCaptchaPenaltyMs(updatedTrainer.captchaFailStreak);
          const penaltyUntil = new Date(now.getTime() + penaltyMs);
          const refreshed = buildRandomCaptchaPuzzle(parsed.triggerReason);
          const updated = await tx.captchaChallenge.update({
            where: { userId: userMeta.userId },
            data: {
              speciesId: 0,
              question: refreshed.question,
              correctAnswer: refreshed.correctAnswer,
              optionsJson: toStoredJson(refreshed.stored),
              attempts: 0,
              penaltyUntil,
            },
          });

          return {
            ok: true,
            correct: false,
            remainingAttempts: 0,
            penaltyUntil,
            updatedChallenge: toCaptchaView(updated, refreshed.stored),
          } satisfies VerifyCaptchaOutcome;
        }

        const rotated = buildRandomCaptchaPuzzle(
          parsed.triggerReason,
          undefined,
          parsed.rerollsUsed,
        );
        const updated = await tx.captchaChallenge.update({
          where: { userId: userMeta.userId },
          data: {
            question: rotated.question,
            correctAnswer: rotated.correctAnswer,
            optionsJson: toStoredJson(rotated.stored),
            attempts: nextAttempts,
          },
        });

        return {
          ok: true,
          correct: false,
          remainingAttempts: CAPTCHA_MAX_ATTEMPTS - nextAttempts,
          penaltyUntil: null,
          updatedChallenge: toCaptchaView(updated, rotated.stored),
        } satisfies VerifyCaptchaOutcome;
      }),
    );

    if (outcome.ok && outcome.correct) {
      pendingCaptchaUsers.delete(userMeta.userId);
      commandSpamGuard.resetUser(userMeta.userId);
      antiCheatTracker.onCaptchaSolved(userMeta.userId);
    } else if (
      (outcome.ok && !outcome.correct) ||
      (!outcome.ok && outcome.reason === 'PENALTY_LOCKED')
    ) {
      pendingCaptchaUsers.add(userMeta.userId);
    } else if (!outcome.ok && outcome.reason === 'NO_ACTIVE_CAPTCHA') {
      pendingCaptchaUsers.delete(userMeta.userId);
    }

    return outcome;
  }
}

export const captchaService = new CaptchaService();
