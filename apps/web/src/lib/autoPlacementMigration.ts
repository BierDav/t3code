import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  HostResourcesSnapshot,
  ScopedThreadRef,
  ThreadHandoffOption,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-react";

import {
  forgetThreadAutoPlaced,
  markThreadAutoPlaced,
  readAutoPlacedThreadKeys,
} from "../autoPlacedThreadStore";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { getClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell, readThreadShells, subscribeThreadShells } from "../state/entities";
import { readEnvironment } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { threadHandoffEnvironment } from "../state/threadHandoff";
import {
  eligibleMigrationTargets,
  isAvailableForAuto,
  pickMigrationTarget,
  selectAutoPlacedThreadsToMigrate,
  threadIsBusyForMigration,
} from "./autoPlacementMigration.logic";

type MoveOutcome =
  | { readonly kind: "moving"; readonly target: ThreadHandoffOption }
  | { readonly kind: "no-target" }
  | { readonly kind: "failed"; readonly message: string | null };

/** Threads waiting for their turn to end before they leave the machine Auto was turned off for. */
const waiting = new Map<string, ScopedThreadRef>();
/** Moves under way, so the thread keeps its Auto mark on the machine it lands on. */
const departing = new Map<string, ScopedThreadRef>();
const inProgress = new Set<string>();
let stopWatching: (() => void) | null = null;

const isConnected = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.connection.phase === "connected";

const machineLabel = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.label ?? environmentId;

async function readHostResources(
  environmentIds: ReadonlyArray<EnvironmentId>,
): Promise<Map<EnvironmentId, { resources: HostResourcesSnapshot | null; receivedAt: number }>> {
  const samples = await Promise.all(
    environmentIds.map(async (environmentId) => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        serverEnvironment.hostResources({ environmentId, input: {} }),
        { refresh: true, reportFailure: false, signal: AbortSignal.timeout(5_000) },
      );
      return [
        environmentId,
        {
          resources: result._tag === "Success" ? result.value : null,
          receivedAt: Date.now(),
        },
      ] as const;
    }),
  );
  return new Map(samples);
}

async function moveThread(ref: ScopedThreadRef): Promise<MoveOutcome> {
  const listed = await executeAtomQuery(
    appAtomRegistry,
    threadHandoffEnvironment.options({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId },
    }),
    { refresh: true, reportFailure: false, signal: AbortSignal.timeout(20_000) },
  );
  if (listed._tag === "Failure") {
    const error = squashAtomCommandFailure(listed);
    return { kind: "failed", message: error instanceof Error ? error.message : null };
  }
  const { loadBalancingWeights: weights } = getClientSettings();
  const filter = { sourceEnvironmentId: ref.environmentId, weights, isConnected };
  const candidates = eligibleMigrationTargets(listed.value.options, filter);
  if (candidates.length === 0) return { kind: "no-target" };
  const resources = await readHostResources(candidates.map((option) => option.environmentId));
  const target = pickMigrationTarget(candidates, { ...filter, resources, now: Date.now() });
  if (target === null) return { kind: "no-target" };

  const key = scopedThreadKey(ref);
  departing.set(key, ref);
  ensureWatching();
  const started = await runAtomCommand(
    appAtomRegistry,
    threadHandoffEnvironment.start,
    {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, environmentId: target.environmentId },
    },
    { reportFailure: false },
  );
  if (started._tag === "Failure") {
    departing.delete(key);
    stopWatchingWhenIdle();
    if (isAtomCommandInterrupted(started)) return { kind: "failed", message: null };
    const error = squashAtomCommandFailure(started);
    return { kind: "failed", message: error instanceof Error ? error.message : null };
  }
  if (started.value.state === "departed") {
    carryAutoPlacement(ref, scopeThreadRef(started.value.environmentId, started.value.threadId));
  }
  return { kind: "moving", target };
}

function carryAutoPlacement(from: ScopedThreadRef, to: ScopedThreadRef) {
  departing.delete(scopedThreadKey(from));
  forgetThreadAutoPlaced(from);
  markThreadAutoPlaced(to);
  stopWatchingWhenIdle();
}

function threadLabel(ref: ScopedThreadRef): string {
  return readThreadShell(ref)?.title || ref.threadId;
}

function reportQueuedOutcome(ref: ScopedThreadRef, outcome: MoveOutcome) {
  const thread = threadLabel(ref);
  const machine = machineLabel(ref.environmentId);
  if (outcome.kind === "moving") {
    toastManager.add({
      type: "success",
      title: m(msg`Moving ${{ thread }} to ${{ target: outcome.target.label }}`),
      timeout: 5_000,
    });
    return;
  }
  toastManager.add(
    stackedThreadToast({
      type: outcome.kind === "no-target" ? "warning" : "error",
      title: m(msg`${{ thread }} stays on ${{ machine }}`),
      description:
        outcome.kind === "no-target"
          ? m(msg("No other machine available for Auto can take it."))
          : (outcome.message ?? undefined),
    }),
  );
}

/** Moves a waiting thread once its turn ends, unless Auto came back on for its machine. */
function processWaiting() {
  for (const [key, ref] of waiting) {
    if (inProgress.has(key)) continue;
    const thread = readThreadShell(ref);
    if (
      thread === null ||
      thread.deletedAt !== null ||
      !readAutoPlacedThreadKeys().has(key) ||
      isAvailableForAuto(getClientSettings().loadBalancingWeights, ref.environmentId)
    ) {
      waiting.delete(key);
      continue;
    }
    if (threadIsBusyForMigration(thread)) continue;
    waiting.delete(key);
    inProgress.add(key);
    void moveThread(ref)
      .then((outcome) => reportQueuedOutcome(ref, outcome))
      .finally(() => {
        inProgress.delete(key);
        stopWatchingWhenIdle();
      });
  }
}

/** A move that finishes after `start` returns lands under a new thread id on the target. */
function processDeparting() {
  for (const ref of departing.values()) {
    const handoff = readThreadShell(ref)?.handoff;
    if (handoff?.state === "departed") {
      carryAutoPlacement(ref, scopeThreadRef(handoff.environmentId, handoff.threadId));
    } else if (handoff?.state === "failed") {
      departing.delete(scopedThreadKey(ref));
    }
  }
}

function ensureWatching() {
  if (stopWatching !== null) return;
  stopWatching = subscribeThreadShells(() => {
    processDeparting();
    processWaiting();
    stopWatchingWhenIdle();
  });
}

function stopWatchingWhenIdle() {
  if (waiting.size > 0 || departing.size > 0 || inProgress.size > 0) return;
  stopWatching?.();
  stopWatching = null;
}

/**
 * Turning Auto off for a machine moves every thread Auto machine selection put there to the
 * best other machine still in Auto, over T3's built-in thread move. Threads the user pinned to
 * that machine stay. A thread mid-turn moves once the turn ends, so no running turn is cut off.
 */
export async function migrateAutoPlacedThreads(sourceEnvironmentId: EnvironmentId): Promise<void> {
  const { idle, busy } = selectAutoPlacedThreadsToMigrate(
    readThreadShells(),
    sourceEnvironmentId,
    readAutoPlacedThreadKeys(),
  );
  if (idle.length === 0 && busy.length === 0) return;

  for (const thread of busy) {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    waiting.set(scopedThreadKey(ref), ref);
  }
  if (busy.length > 0) ensureWatching();

  const refs = idle
    .map((thread) => scopeThreadRef(thread.environmentId, thread.id))
    .filter((ref) => !inProgress.has(scopedThreadKey(ref)));
  for (const ref of refs) inProgress.add(scopedThreadKey(ref));
  const outcomes = await Promise.all(
    refs.map((ref) =>
      moveThread(ref).finally(() => {
        inProgress.delete(scopedThreadKey(ref));
      }),
    ),
  );
  stopWatchingWhenIdle();
  // Turns that ended while the idle threads were moving.
  processWaiting();

  const moving = outcomes.filter((outcome) => outcome.kind === "moving").length;
  const stranded = outcomes.filter((outcome) => outcome.kind === "no-target").length;
  const failures = outcomes.flatMap((outcome) =>
    outcome.kind === "failed" ? [outcome.message] : [],
  );
  const lines: string[] = [];
  if (moving > 0) {
    lines.push(
      m(
        msg`${plural(
          { count: moving },
          {
            one: part`${{ count: moving }} thread is moving to another machine.`,
            other: part`${{ count: moving }} threads are moving to other machines.`,
          },
        )}`,
      ),
    );
  }
  if (busy.length > 0) {
    lines.push(
      m(
        msg`${plural(
          { count: busy.length },
          {
            one: part`${{ count: busy.length }} thread moves once its turn ends.`,
            other: part`${{ count: busy.length }} threads move once their turns end.`,
          },
        )}`,
      ),
    );
  }
  if (stranded > 0) {
    lines.push(
      m(
        msg`${plural(
          { count: stranded },
          {
            one: part`${{ count: stranded }} thread stays: no other machine available for Auto can take it.`,
            other: part`${{ count: stranded }} threads stay: no other machine available for Auto can take them.`,
          },
        )}`,
      ),
    );
  }
  if (failures.length > 0) {
    lines.push(
      m(
        msg`${plural(
          { count: failures.length },
          {
            one: part`${{ count: failures.length }} thread could not move.`,
            other: part`${{ count: failures.length }} threads could not move.`,
          },
        )}`,
      ),
      ...failures.filter((message): message is string => message !== null),
    );
  }
  toastManager.add(
    stackedThreadToast({
      type: stranded > 0 || failures.length > 0 ? "warning" : "success",
      title: m(msg`Moving Auto threads off ${{ machine: machineLabel(sourceEnvironmentId) }}`),
      description: lines.join("\n"),
    }),
  );
}
