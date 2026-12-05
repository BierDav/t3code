import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  type HostResourcesSnapshot,
  ThreadId,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type MigrationThreadShell,
  eligibleMigrationTargets,
  isAvailableForAuto,
  pickMigrationTarget,
  selectAutoPlacedThreadsToMigrate,
} from "./autoPlacementMigration.logic";

const SOURCE = EnvironmentId.make("env-source");
const BIG = EnvironmentId.make("env-big");
const SMALL = EnvironmentId.make("env-small");
const MANUAL = EnvironmentId.make("env-manual");
const OFFLINE = EnvironmentId.make("env-offline");
const NOW = 1_000_000;

function thread(
  id: string,
  overrides: Partial<MigrationThreadShell> & { readonly running?: boolean } = {},
): MigrationThreadShell {
  const { running, ...rest } = overrides;
  return {
    environmentId: SOURCE,
    id: ThreadId.make(id),
    archivedAt: null,
    deletedAt: null,
    handoff: null,
    runtime: (running
      ? { status: "running", activeRunId: "run-1" }
      : { status: "idle", activeRunId: null }) as unknown as MigrationThreadShell["runtime"],
    pendingBackgroundTasks: [],
    ...rest,
  };
}

const autoKeys = (...threads: MigrationThreadShell[]) =>
  new Set(
    threads.map((candidate) =>
      scopedThreadKey({ environmentId: candidate.environmentId, threadId: candidate.id }),
    ),
  );

function option(environmentId: EnvironmentId, reason: string | null = null): ThreadHandoffOption {
  return { environmentId, label: environmentId, projectId: null, reason };
}

function sample(
  cpuCount: number,
  cpuUtilization: number,
): {
  resources: HostResourcesSnapshot;
  receivedAt: number;
} {
  return {
    resources: {
      sampledAt: NOW,
      cpuUtilization,
      cpuCount,
      availableMemoryBytes: 8,
      totalMemoryBytes: 16,
    },
    receivedAt: NOW,
  };
}

const connected = (environmentId: EnvironmentId) => environmentId !== OFFLINE;

describe("selectAutoPlacedThreadsToMigrate", () => {
  it("selects the threads Auto machine selection put on the machine turned to Manual only", () => {
    const idle = thread("auto-idle");
    const running = thread("auto-running", { running: true });
    const subagent = thread("auto-subagent", {
      pendingBackgroundTasks: [
        { kind: "subagent" },
      ] as unknown as MigrationThreadShell["pendingBackgroundTasks"],
    });
    const result = selectAutoPlacedThreadsToMigrate(
      [idle, running, subagent],
      SOURCE,
      autoKeys(idle, running, subagent),
    );
    expect(result.idle.map((candidate) => candidate.id)).toEqual(["auto-idle"]);
    // A running turn is never cut off: those threads wait for it to end.
    expect(result.busy.map((candidate) => candidate.id)).toEqual(["auto-running", "auto-subagent"]);
  });

  it("leaves threads the user pinned to the machine where they are", () => {
    const auto = thread("auto");
    const pinned = thread("pinned");
    const pinnedRunning = thread("pinned-running", { running: true });
    const result = selectAutoPlacedThreadsToMigrate(
      [auto, pinned, pinnedRunning],
      SOURCE,
      autoKeys(auto),
    );
    expect(result.idle.map((candidate) => candidate.id)).toEqual(["auto"]);
    expect(result.busy).toEqual([]);
  });

  it("skips Auto threads on other machines and threads that cannot move", () => {
    const elsewhere = thread("elsewhere", { environmentId: BIG });
    const archived = thread("archived", { archivedAt: "2026-12-01T00:00:00.000Z" });
    const deleted = thread("deleted", { deletedAt: "2026-12-01T00:00:00.000Z" });
    const moving = thread("moving", {
      handoff: {
        state: "departing",
        handoffId: "h1",
        environmentId: BIG,
        label: "big",
      } as MigrationThreadShell["handoff"],
    });
    const retry = thread("retry", {
      handoff: {
        state: "failed",
        handoffId: "h2",
        environmentId: BIG,
        label: "big",
        lastError: "boom",
      } as MigrationThreadShell["handoff"],
    });
    const result = selectAutoPlacedThreadsToMigrate(
      [elsewhere, archived, deleted, moving, retry],
      SOURCE,
      autoKeys(elsewhere, archived, deleted, moving, retry),
    );
    // A failed move can be tried again.
    expect(result.idle.map((candidate) => candidate.id)).toEqual(["retry"]);
    expect(result.busy).toEqual([]);
  });
});

describe("migration targets", () => {
  it("treats weight 0 as Manual only and an unset weight as Normal", () => {
    expect(isAvailableForAuto({ [MANUAL]: 0 }, MANUAL)).toBe(false);
    expect(isAvailableForAuto({}, BIG)).toBe(true);
    expect(isAvailableForAuto({ [SMALL]: 25 }, SMALL)).toBe(true);
  });

  it("skips Manual-only, offline, unreachable and source machines", () => {
    const options = [
      option(SOURCE),
      option(MANUAL),
      option(OFFLINE),
      option(SMALL, "Not answering right now."),
      option(BIG),
    ];
    const eligible = eligibleMigrationTargets(options, {
      sourceEnvironmentId: SOURCE,
      weights: { [SOURCE]: 0, [MANUAL]: 0 },
      isConnected: connected,
    });
    expect(eligible.map((candidate) => candidate.environmentId)).toEqual([BIG]);
  });

  it("picks the machine with the most free capacity, weighted by its preference", () => {
    const options = [option(BIG), option(SMALL), option(MANUAL), option(OFFLINE)];
    const resources = new Map([
      [BIG, sample(8, 0.5)],
      [SMALL, sample(4, 0.5)],
      // Idle and huge, but out of Auto or unreachable from this client.
      [MANUAL, sample(64, 0)],
      [OFFLINE, sample(64, 0)],
    ]);
    const input = {
      sourceEnvironmentId: SOURCE,
      isConnected: connected,
      resources,
      now: NOW,
    };
    expect(
      pickMigrationTarget(options, { ...input, weights: { [MANUAL]: 0 } })?.environmentId,
    ).toBe(BIG);
    // Prefer (100) on the smaller machine outweighs Less often (25) on the bigger one.
    expect(
      pickMigrationTarget(options, { ...input, weights: { [MANUAL]: 0, [BIG]: 25, [SMALL]: 100 } })
        ?.environmentId,
    ).toBe(SMALL);
  });

  it("falls back to the highest preference when no machine has a fresh sample", () => {
    const options = [option(BIG), option(SMALL)];
    const target = pickMigrationTarget(options, {
      sourceEnvironmentId: SOURCE,
      weights: { [BIG]: 25, [SMALL]: 100 },
      isConnected: connected,
      resources: new Map(),
      now: NOW,
    });
    expect(target?.environmentId).toBe(SMALL);
  });

  it("finds no target when every other machine is Manual only or offline", () => {
    const target = pickMigrationTarget([option(MANUAL), option(OFFLINE), option(SOURCE)], {
      sourceEnvironmentId: SOURCE,
      weights: { [MANUAL]: 0 },
      isConnected: connected,
      resources: new Map([[MANUAL, sample(8, 0)]]),
      now: NOW,
    });
    expect(target).toBeNull();
  });
});
