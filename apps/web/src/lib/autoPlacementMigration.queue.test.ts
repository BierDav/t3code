import {
  EnvironmentId,
  type HostResourcesSnapshot,
  type ScopedThreadRef,
  ThreadId,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { MigrationThreadShell } from "./autoPlacementMigration.logic";
import {
  type AutoPlacementMigrationDeps,
  createAutoPlacementMigration,
} from "./autoPlacementMigration.queue";

const SOURCE = EnvironmentId.make("env-source");
const TARGET = EnvironmentId.make("env-target");
const OTHER = EnvironmentId.make("env-other");
const THREAD = ThreadId.make("thread-1");
const KEY = `${SOURCE}:${THREAD}`;

type Result<A> = { ok: true; value: A } | { ok: false; message: string | null };

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Lets the fakes' promise chains run out; every fake here settles on microtasks. */
async function flush() {
  for (let step = 0; step < 50; step += 1) await Promise.resolve();
}

function idleRuntime() {
  return { status: "idle", activeRunId: null } as unknown as MigrationThreadShell["runtime"];
}

function runningRuntime() {
  return { status: "running", activeRunId: "run-1" } as unknown as MigrationThreadShell["runtime"];
}

function option(environmentId: EnvironmentId): ThreadHandoffOption {
  return { environmentId, label: environmentId, projectId: null, reason: null };
}

/** A world of one Auto thread on SOURCE, with fakes the test can steer. */
function harness(
  options: {
    readonly weights?: Record<string, number>;
    readonly targets?: ReadonlyArray<ThreadHandoffOption>;
  } = {},
) {
  const state = {
    weights: { ...options.weights } as Record<string, number>,
    hydrated: true,
    thread: {
      environmentId: SOURCE,
      id: THREAD,
      autoPlaced: true,
      archivedAt: null,
      deletedAt: null,
      handoff: null,
      runtime: idleRuntime(),
      pendingBackgroundTasks: [],
    } as MigrationThreadShell,
    connected: new Set<EnvironmentId>([SOURCE, TARGET, OTHER]),
    now: 1_000_000,
    saveResult: true as boolean,
    targets: options.targets ?? [option(TARGET)],
    canRun: (_option: ThreadHandoffOption) => true,
    resourcesGate: null as Promise<void> | null,
    resourcesRead: deferred<void>(),
    startResults: [] as Array<Result<void>>,
  };
  const starts: Array<{ ref: ScopedThreadRef; target: EnvironmentId }> = [];
  const summaries: Array<{ moving: number; waiting: number; stranded: number }> = [];
  const timers: Array<{ run: () => void; at: number }> = [];
  const deps: AutoPlacementMigrationDeps<MigrationThreadShell> = {
    threadKey: (ref) => `${ref.environmentId}:${ref.threadId}`,
    threadRef: (thread) => ({ environmentId: thread.environmentId, threadId: thread.id }),
    readThreads: () => [state.thread],
    readThread: (ref) =>
      ref.environmentId === state.thread.environmentId && ref.threadId === state.thread.id
        ? state.thread
        : null,
    readSettings: () => ({
      hydrated: state.hydrated,
      loadBalancingEnabled: true,
      weights: state.weights,
    }),
    saveWeight: async (environmentId, weight) => {
      const previous = state.weights[environmentId];
      // Applied at once, like the real optimistic settings update.
      state.weights = { ...state.weights, [environmentId]: weight };
      await flush();
      if (!state.saveResult) {
        state.weights = { ...state.weights, [environmentId]: previous ?? 50 };
      }
      return state.saveResult;
    },
    isConnected: (environmentId) => state.connected.has(environmentId),
    listTargets: async () => ({ ok: true, value: state.targets }),
    canRunThread: (_thread, candidate) => state.canRun(candidate),
    readResources: async (environmentIds) => {
      state.resourcesRead.resolve();
      if (state.resourcesGate !== null) await state.resourcesGate;
      return new Map(
        environmentIds.map((environmentId) => [
          environmentId,
          {
            resources: {
              sampledAt: state.now,
              cpuUtilization: 0.1,
              cpuCount: 8,
              availableMemoryBytes: 8,
              totalMemoryBytes: 16,
            } satisfies HostResourcesSnapshot,
            receivedAt: state.now,
          },
        ]),
      );
    },
    startMove: async (ref, target) => {
      starts.push({ ref, target: target.environmentId });
      return state.startResults.shift() ?? { ok: true, value: undefined };
    },
    reportMoving: () => {},
    reportStays: () => {},
    reportSummary: (_source, summary) => summaries.push(summary),
    now: () => state.now,
    setTimer: (run, delayMs) => {
      const timer = { run, at: state.now + delayMs };
      timers.push(timer);
      return () => {
        const index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
      };
    },
  };
  const migration = createAutoPlacementMigration(deps);
  const advance = (ms: number) => {
    state.now += ms;
    for (const timer of timers.filter((candidate) => candidate.at <= state.now)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.run();
    }
  };
  return { state, starts, summaries, migration, advance };
}

describe("turning Auto off for a machine", () => {
  it("moves its Auto threads once the change is saved", async () => {
    const { starts, summaries, migration } = harness();
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts).toEqual([{ ref: { environmentId: SOURCE, threadId: THREAD }, target: TARGET }]);
    expect(summaries).toEqual([expect.objectContaining({ moving: 1 })]);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("moves nothing when the save fails", async () => {
    const { state, starts, migration } = harness();
    state.saveResult = false;
    const saving = migration.setMachineWeight(SOURCE, 0);
    // Thread updates while the save is in flight see the unsaved Manual only, and wait.
    migration.reconcile();
    await saving;
    migration.reconcile();
    await flush();
    expect(starts).toEqual([]);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("drops the move when Auto comes back on during the target lookup", async () => {
    const { state, starts, migration } = harness();
    const gate = deferred<void>();
    state.resourcesGate = gate.promise;
    const turningOff = migration.setMachineWeight(SOURCE, 0);
    await state.resourcesRead.promise;
    // The user turns the switch back on while host resources are read.
    state.weights = { ...state.weights, [SOURCE]: 50 };
    gate.resolve();
    await turningOff;
    expect(starts).toEqual([]);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("does not move to a machine turned Manual only during the lookup", async () => {
    const { state, starts, migration } = harness();
    const gate = deferred<void>();
    state.resourcesGate = gate.promise;
    const turningOff = migration.setMachineWeight(SOURCE, 0);
    await state.resourcesRead.promise;
    state.weights = { ...state.weights, [TARGET]: 0 };
    gate.resolve();
    await turningOff;
    expect(starts).toEqual([]);
    // No machine is left, so the thread waits to retry.
    expect(migration.pendingKeys()).toEqual([KEY]);
  });

  it("skips machines without the thread's provider", async () => {
    const { state, starts, migration } = harness({ targets: [option(TARGET), option(OTHER)] });
    state.canRun = (candidate) => candidate.environmentId === OTHER;
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts.map((start) => start.target)).toEqual([OTHER]);
  });
});

describe("threads waiting to move", () => {
  it("moves a running thread once its turn ends", async () => {
    const { state, starts, summaries, migration } = harness();
    state.thread = { ...state.thread, runtime: runningRuntime() };
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts).toEqual([]);
    expect(summaries).toEqual([expect.objectContaining({ waiting: 1 })]);
    state.thread = { ...state.thread, runtime: idleRuntime() };
    migration.reconcile();
    await flush();
    expect(starts.map((start) => start.target)).toEqual([TARGET]);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("keeps a thread queued when the server refuses because a turn started, and retries when idle", async () => {
    const { state, starts, migration } = harness();
    state.startResults.push({
      ok: false,
      message: "The thread is running a turn. Stop it, then move it.",
    });
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts).toHaveLength(1);
    expect(migration.pendingKeys()).toEqual([KEY]);

    // The turn that made the server refuse is running.
    state.thread = { ...state.thread, runtime: runningRuntime() };
    migration.reconcile();
    await flush();
    expect(starts).toHaveLength(1);

    // It ends: the move goes again at once, without waiting out a backoff.
    state.thread = { ...state.thread, runtime: idleRuntime() };
    migration.reconcile();
    await flush();
    expect(starts).toHaveLength(2);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("waits out a disconnect and retries a failed move after a backoff", async () => {
    const { state, starts, migration, advance } = harness();
    state.startResults.push({ ok: false, message: "Not answering right now." });
    await migration.setMachineWeight(SOURCE, 0);
    expect(migration.pendingKeys()).toEqual([KEY]);

    state.connected.delete(SOURCE);
    advance(60_000);
    await flush();
    expect(starts).toHaveLength(1);

    state.connected.add(SOURCE);
    migration.reconcile();
    await flush();
    expect(starts).toHaveLength(2);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("picks up waiting threads after a reload", async () => {
    // A new page: settings already say Manual only, and nothing was queued in this session.
    const { state, starts, migration } = harness({ weights: { [SOURCE]: 0 } });
    state.hydrated = false;
    migration.reconcile();
    await flush();
    expect(starts).toEqual([]);

    state.hydrated = true;
    state.thread = { ...state.thread, runtime: runningRuntime() };
    migration.reconcile();
    await flush();
    expect(migration.pendingKeys()).toEqual([KEY]);

    state.thread = { ...state.thread, runtime: idleRuntime() };
    migration.reconcile();
    await flush();
    expect(starts.map((start) => start.target)).toEqual([TARGET]);
  });

  it("forgets a waiting thread when Auto comes back on for its machine", async () => {
    const { state, starts, migration } = harness({ weights: { [SOURCE]: 0 } });
    state.thread = { ...state.thread, runtime: runningRuntime() };
    migration.reconcile();
    expect(migration.pendingKeys()).toEqual([KEY]);
    await migration.setMachineWeight(SOURCE, 50);
    state.thread = { ...state.thread, runtime: idleRuntime() };
    migration.reconcile();
    await flush();
    expect(starts).toEqual([]);
    expect(migration.pendingKeys()).toEqual([]);
  });
});
