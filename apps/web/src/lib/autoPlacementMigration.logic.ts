import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { chooseLoadBalancedEnvironment } from "@t3tools/client-runtime/load-balancing";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";

import type { EnvironmentId, HostResourcesSnapshot, ThreadHandoffOption } from "@t3tools/contracts";

/** The weight a machine has before anyone sets one: Normal. */
const DEFAULT_LOAD_BALANCING_WEIGHT = 50;

function loadBalancingWeight(
  weights: Readonly<Record<string, number>>,
  environmentId: EnvironmentId,
): number {
  return weights[environmentId] ?? DEFAULT_LOAD_BALANCING_WEIGHT;
}

/** A machine takes part in Auto machine selection unless it is set to Manual only. */
export function isAvailableForAuto(
  weights: Readonly<Record<string, number>>,
  environmentId: EnvironmentId,
): boolean {
  const weight = loadBalancingWeight(weights, environmentId);
  return Number.isFinite(weight) && weight > 0;
}

export type MigrationThreadShell = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "archivedAt"
  | "deletedAt"
  | "handoff"
  | "runtime"
  | "pendingBackgroundTasks"
>;

/** A turn, or a background subagent that outlives one, still changes what a move would pack. */
export function threadIsBusyForMigration(thread: MigrationThreadShell): boolean {
  return (
    threadRuntimeIsActive(thread.runtime) ||
    thread.pendingBackgroundTasks.some((task) => task.kind === "subagent")
  );
}

/**
 * Threads on `sourceEnvironmentId` that Auto machine selection put there and that can still
 * move. Threads the user pinned to that machine are not in `autoPlacedThreadKeys`, so they stay.
 * Idle threads move now; busy ones wait for their turn to end.
 */
export function selectAutoPlacedThreadsToMigrate<Thread extends MigrationThreadShell>(
  threads: ReadonlyArray<Thread>,
  sourceEnvironmentId: EnvironmentId,
  autoPlacedThreadKeys: ReadonlySet<string>,
): { readonly idle: Thread[]; readonly busy: Thread[] } {
  const idle: Thread[] = [];
  const busy: Thread[] = [];
  for (const thread of threads) {
    if (
      thread.environmentId !== sourceEnvironmentId ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      !threadCanStartHandoff(thread.handoff) ||
      !autoPlacedThreadKeys.has(
        scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
      )
    ) {
      continue;
    }
    (threadIsBusyForMigration(thread) ? busy : idle).push(thread);
  }
  return { idle, busy };
}

/**
 * Linked machines a thread can move to: the source machine's handoff options that can take
 * it without a project choice, minus machines that are offline or set to Manual only.
 */
export function eligibleMigrationTargets(
  options: ReadonlyArray<ThreadHandoffOption>,
  input: {
    readonly sourceEnvironmentId: EnvironmentId;
    readonly weights: Readonly<Record<string, number>>;
    readonly isConnected: (environmentId: EnvironmentId) => boolean;
  },
): ThreadHandoffOption[] {
  return options.filter(
    (option) =>
      option.reason === null &&
      option.environmentId !== input.sourceEnvironmentId &&
      input.isConnected(option.environmentId) &&
      isAvailableForAuto(input.weights, option.environmentId),
  );
}

/**
 * The machine a migrating thread moves to, chosen the way Auto machine selection picks one for
 * a new thread: free CPU and memory weighted by each machine's preference. When no eligible
 * machine has a fresh resource sample, the highest preference wins, so the thread still leaves
 * a machine the user took out of Auto.
 */
export function pickMigrationTarget(
  options: ReadonlyArray<ThreadHandoffOption>,
  input: {
    readonly sourceEnvironmentId: EnvironmentId;
    readonly weights: Readonly<Record<string, number>>;
    readonly isConnected: (environmentId: EnvironmentId) => boolean;
    readonly resources: ReadonlyMap<
      EnvironmentId,
      { readonly resources: HostResourcesSnapshot | null; readonly receivedAt?: number }
    >;
    readonly now: number;
  },
): ThreadHandoffOption | null {
  const eligible = eligibleMigrationTargets(options, input);
  if (eligible.length === 0) return null;
  const balanced = chooseLoadBalancedEnvironment(
    eligible.map((option) => {
      const sample = input.resources.get(option.environmentId);
      return {
        environmentId: option.environmentId,
        resources: sample?.resources ?? null,
        ...(sample?.receivedAt === undefined ? {} : { receivedAt: sample.receivedAt }),
        weight: loadBalancingWeight(input.weights, option.environmentId),
      };
    }),
    input.now,
  );
  if (balanced !== null) {
    return eligible.find((option) => option.environmentId === balanced) ?? null;
  }
  let best: ThreadHandoffOption | null = null;
  for (const option of eligible) {
    if (
      best === null ||
      loadBalancingWeight(input.weights, option.environmentId) >
        loadBalancingWeight(input.weights, best.environmentId)
    ) {
      best = option;
    }
  }
  return best;
}
