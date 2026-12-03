import { createHmac, randomBytes } from 'node:crypto';
import { BALL_CATALOG } from '../catalog/ball-catalog';
import type { BallId, CreatureSpecies } from '../types';

export interface CachedEncounterPreview {
  readonly userId: string;
  readonly species: CreatureSpecies;
  readonly isShiny: boolean;
  readonly expiresAtMs: number;
  readonly spawnedAtMs: number;
}

const MAX_PREVIEW_ENTRIES = 2_000;
const CATCH_TOKEN_SECRET = randomBytes(16).toString('hex');
const ALL_CATCH_SLOTS: readonly (BallId | 'trap')[] = [
  ...BALL_CATALOG.map((b) => b.id),
  'trap',
];

const activeUserActionLocks = new Set<string>();
const wildPreviewCache = new Map<string, CachedEncounterPreview>();
const fishPreviewCache = new Map<string, CachedEncounterPreview>();

function prunePreviewMap(cache: Map<string, CachedEncounterPreview>, nowMs: number): void {
  if (cache.size <= MAX_PREVIEW_ENTRIES) {
    return;
  }
  for (const [key, entry] of cache.entries()) {
    if (entry.expiresAtMs <= nowMs) {
      cache.delete(key);
    }
  }
  while (cache.size > MAX_PREVIEW_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (!oldest) {
      break;
    }
    cache.delete(oldest);
  }
}

/**
 * Generates an opaque 10-char HMAC token for a ball button or honeypot trap slot,
 * hiding plain-text ball names from selfbots inspecting Discord component JSON.
 */
export function buildCatchSlotToken(encounterId: string, slot: BallId | 'trap'): string {
  return createHmac('sha256', CATCH_TOKEN_SECRET)
    .update(`${encounterId}:${slot}`)
    .digest('hex')
    .slice(0, 10);
}

/**
 * Resolves an opaque HMAC token back to a BallId or 'trap' for a given encounterId.
 * Rejects plain-text ball names like 'pokeball'.
 */
export function resolveCatchSlotToken(
  encounterId: string,
  token: string,
): BallId | 'trap' | null {
  if (!/^[0-9a-f]{10}$/.test(token)) {
    return null;
  }
  for (const candidate of ALL_CATCH_SLOTS) {
    if (buildCatchSlotToken(encounterId, candidate) === token) {
      return candidate;
    }
  }
  return null;
}

/**
 * Inserts invisible zero-width joiners deterministically into button labels
 * so humans see normal text while naive string-matching selfbots fail.
 */
export function obfuscateButtonLabel(label: string, encounterId: string): string {
  if (label.length < 2) {
    return label;
  }
  const digest = createHmac('sha256', CATCH_TOKEN_SECRET)
    .update(`lbl:${encounterId}:${label}`)
    .digest();
  const zw = (digest[0] ?? 0) % 2 === 0 ? '\u200b' : '\u2060';
  return `${label.slice(0, 1)}${zw}${label.slice(1)}`;
}

export function tryAcquireEncounterLock(userId: string): boolean {
  if (activeUserActionLocks.has(userId)) {
    return false;
  }
  activeUserActionLocks.add(userId);
  return true;
}

export function releaseEncounterLock(userId: string): void {
  activeUserActionLocks.delete(userId);
}

export function setWildPreview(
  encounterId: string,
  preview: CachedEncounterPreview,
): void {
  prunePreviewMap(wildPreviewCache, Date.now());
  wildPreviewCache.set(encounterId, preview);
}

export function getWildPreview(encounterId: string): CachedEncounterPreview | undefined {
  const entry = wildPreviewCache.get(encounterId);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAtMs <= Date.now()) {
    wildPreviewCache.delete(encounterId);
    return undefined;
  }
  return entry;
}

export function deleteWildPreview(encounterId: string): void {
  wildPreviewCache.delete(encounterId);
}

export function setFishPreview(
  encounterId: string,
  preview: CachedEncounterPreview,
): void {
  prunePreviewMap(fishPreviewCache, Date.now());
  fishPreviewCache.set(encounterId, preview);
}

export function getFishPreview(encounterId: string): CachedEncounterPreview | undefined {
  const entry = fishPreviewCache.get(encounterId);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAtMs <= Date.now()) {
    fishPreviewCache.delete(encounterId);
    return undefined;
  }
  return entry;
}

export function deleteFishPreview(encounterId: string): void {
  fishPreviewCache.delete(encounterId);
}
