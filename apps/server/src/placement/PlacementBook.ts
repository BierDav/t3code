import type {
  ModelSelection,
  PlacementCooldown,
  PlacementMove,
  PlacementProfileDecision,
  ProjectId,
  ServerProvider,
  ServerSettings,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import {
  placementAcceptsNewWork,
  placementEntryKey,
  type PlacementLoad,
  rankPlacementProfile,
} from "@t3tools/shared/placement";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";

const HOUR = 3_600_000;
/** How far back session readings count toward an account's burn rate. */
const BURN_WINDOW_MS = 45 * 60_000;
const MIN_BURN_SPAN_MS = 10 * 60_000;
const RECENT_BURN_WINDOW_MS = 15 * 60_000;
const MAX_MOVES = 50;
/** No cooldown a linked environment reports is kept for longer than this. */
const MAX_PEER_COOLDOWN_MS = 8 * 24 * HOUR;

interface Sample {
  readonly at: number;
  readonly used: number;
  readonly running: number;
}

/**
 * What the placement worker last saw: hub readings, threads running per account, measured
 * burn rates and recent moves. Thread starts read it to choose an account without waiting on
 * a probe, so it is plain memory shared by the worker and the launch paths of one server.
 */
export interface PlacementBook {
  sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly running: Map<string, number>;
  readonly samples: Map<string, Sample[]>;
  readonly burn: Map<string, number>;
  readonly moves: PlacementMove[];
  /** Accounts a provider refused here, until their reset. */
  readonly limitedUntilByAccount: Map<string, number>;
  /** Of those, the ones whose provider named no reset, so their end is a guess. */
  readonly guessedLimitAccounts: Set<string>;
  /** Accounts this server's usage readings show spent, until their reset; replaced every sweep. */
  spentUntilByAccount: Map<string, number>;
  /** Accounts linked environments report refused or spent, until their reset. */
  readonly peerLimitedUntilByAccount: Map<string, number>;
  checkedAt: number;
}

export function makePlacementBook(): PlacementBook {
  return {
    sources: [],
    running: new Map(),
    samples: new Map(),
    burn: new Map(),
    moves: [],
    limitedUntilByAccount: new Map(),
    guessedLimitAccounts: new Set(),
    spentUntilByAccount: new Map(),
    peerLimitedUntilByAccount: new Map(),
    checkedAt: 0,
  };
}

const shared = makePlacementBook();

export class PlacementBookRef extends Context.Reference<PlacementBook>(
  "t3/placement/PlacementBook",
  { defaultValue: () => shared },
) {}

function placementLoad(book: PlacementBook) {
  return (selection: ModelSelection): PlacementLoad => {
    const key = placementEntryKey(selection);
    const burn = book.burn.get(key);
    return {
      running: book.running.get(key) ?? 0,
      ...(burn === undefined ? {} : { burnPerThreadPerHour: burn }),
    };
  };
}

/**
 * Records one session reading for an account and refreshes its burn rate: the percent one
 * running thread spends per hour over the last readings. A drop means the window reset, so
 * the readings before it no longer count.
 */
export function recordSessionSample(
  book: PlacementBook,
  key: string,
  sample: Sample,
): number | undefined {
  const previous = book.samples.get(key) ?? [];
  const last = previous.at(-1);
  const reset = last !== undefined && sample.used + 0.5 < last.used;
  const kept = reset ? [] : previous.filter((entry) => sample.at - entry.at <= BURN_WINDOW_MS);
  if (reset) book.burn.delete(key);
  const samples = [...kept, sample];
  book.samples.set(key, samples);
  const rate = (readings: ReadonlyArray<Sample>) => {
    const first = readings[0];
    if (first === undefined) return undefined;
    const span = sample.at - first.at;
    const meanRunning =
      readings.reduce((total, entry) => total + entry.running, 0) / readings.length;
    return span >= MIN_BURN_SPAN_MS && meanRunning >= 0.5
      ? Math.max(0, (sample.used - first.used) / (span / HOUR) / meanRunning)
      : undefined;
  };
  const full = rate(samples);
  const recent = rate(samples.filter((entry) => sample.at - entry.at <= RECENT_BURN_WINDOW_MS));
  if (full !== undefined || recent !== undefined) {
    book.burn.set(key, Math.max(full ?? 0, recent ?? 0));
  }
  return book.burn.get(key);
}

export function recordMove(book: PlacementBook, move: PlacementMove) {
  const index = book.moves.findIndex(
    (entry) => entry.threadId === move.threadId && entry.at === move.at,
  );
  if (index >= 0) book.moves.splice(index, 1);
  book.moves.unshift(move);
  book.moves.length = Math.min(book.moves.length, MAX_MOVES);
}

// Gateway Codex and Claude expose several models per named account on one
// instance. Antigravity pools can have separate limits for each routed model.
// Linked environments compare these keys, so they name the account the same way everywhere.
export function placementCooldownKey(selection: Pick<ModelSelection, "instanceId" | "model">) {
  const slash = selection.model.indexOf("/");
  const account =
    (selection.instanceId === "codex" || selection.instanceId === "claudeAgent") && slash > 0
      ? selection.model.slice(0, slash)
      : selection.model;
  return `${selection.instanceId}/${account}`;
}

export function recordPlacementLimit(
  book: PlacementBook,
  selection: ModelSelection,
  failedAt: number,
  reportedReset: number,
) {
  const reported = Number.isFinite(reportedReset) && reportedReset > failedAt;
  const until = reported ? reportedReset : failedAt + 10 * 60_000;
  const key = placementCooldownKey(selection);
  if (until <= (book.limitedUntilByAccount.get(key) ?? 0)) return;
  book.limitedUntilByAccount.set(key, until);
  if (reported) book.guessedLimitAccounts.delete(key);
  else book.guessedLimitAccounts.add(key);
}

export function placementLimitedUntil(book: PlacementBook, selection: ModelSelection, now: number) {
  const reset = book.limitedUntilByAccount.get(placementCooldownKey(selection)) ?? 0;
  return reset > now ? reset : null;
}

function peerLimitedUntil(book: PlacementBook, selection: ModelSelection, now: number) {
  const reset = book.peerLimitedUntilByAccount.get(placementCooldownKey(selection)) ?? 0;
  return reset > now ? reset : null;
}

/** Keeps what a linked environment reports, never past MAX_PEER_COOLDOWN_MS from now. */
export function recordPeerCooldowns(
  book: PlacementBook,
  cooldowns: ReadonlyArray<PlacementCooldown>,
  now: number,
) {
  for (const [key, until] of book.peerLimitedUntilByAccount) {
    if (until <= now) book.peerLimitedUntilByAccount.delete(key);
  }
  for (const cooldown of cooldowns) {
    const until = Math.min(DateTime.toEpochMillis(cooldown.until), now + MAX_PEER_COOLDOWN_MS);
    if (until <= now) continue;
    const known = book.peerLimitedUntilByAccount.get(cooldown.key) ?? 0;
    if (until > known) book.peerLimitedUntilByAccount.set(cooldown.key, until);
  }
}

/**
 * Every cooldown this server knows of, its own and those linked environments reported, so an
 * environment linked to only one of them still hears of the others.
 */
export function shareablePlacementCooldowns(
  book: PlacementBook,
  now: number,
): ReadonlyArray<PlacementCooldown> {
  const merged = new Map<string, number>();
  for (const source of [
    book.limitedUntilByAccount,
    book.spentUntilByAccount,
    book.peerLimitedUntilByAccount,
  ]) {
    for (const [key, until] of source) {
      if (until > now && until > (merged.get(key) ?? 0)) merged.set(key, until);
    }
  }
  return [...merged]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([key, until]) => ({ key, until: DateTime.makeUnsafe(until) }));
}

export function decideProfile(
  book: PlacementBook,
  input: {
    readonly profileId: string;
    readonly settings: ServerSettings;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly now: number;
    readonly projectId?: ProjectId | null;
  },
): PlacementProfileDecision | null {
  const profile = input.settings.placementProfiles[input.profileId];
  if (profile === undefined) return null;
  const decision = rankPlacementProfile({
    id: input.profileId,
    profile,
    policy: input.settings.placementPolicy,
    providers: input.providers,
    sources: book.sources,
    now: input.now,
    load: placementLoad(book),
    settings: input.settings,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
  });
  const ranked = decision.ranked.map((entry) => {
    if (entry.state === "disabled" || entry.state === "unavailable") return entry;
    const reset = placementLimitedUntil(book, entry.selection, input.now);
    if (reset !== null) {
      const guessed = book.guessedLimitAccounts.has(placementCooldownKey(entry.selection));
      return {
        ...entry,
        state: "exhausted" as const,
        reason: "The provider rejected a run on this account until its quota resets.",
        // A guessed end is no reading; nothing should wait on it as on a known reset.
        ...(guessed
          ? {}
          : {
              session: {
                usedPercent: 100,
                resetsAt: DateTime.formatIso(DateTime.makeUnsafe(reset)),
              },
            }),
      };
    }
    const peerReset = peerLimitedUntil(book, entry.selection, input.now);
    if (peerReset !== null && entry.state !== "exhausted") {
      return {
        ...entry,
        state: "exhausted" as const,
        reason: "A linked environment reports this account is out of usage until its reset.",
        session: {
          usedPercent: 100,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(peerReset)),
        },
      };
    }
    return entry;
  });
  return { ...decision, ranked, next: ranked.find(placementAcceptsNewWork)?.selection ?? null };
}
