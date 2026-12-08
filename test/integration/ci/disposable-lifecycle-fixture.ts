import { type ChildProcess } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { type FinalizeTestActors } from '@/scripts/ci/disposable-lifecycle/finalize';
import { lookupGroup, lookupProcess } from '@/scripts/ci/disposable-lifecycle/proc';
import {
  createOwnedRoot,
  removeOwnedRoot,
  type OwnedRoot,
} from '@/scripts/ci/disposable-lifecycle/owned-root';
import {
  assertOwnedProcessAuthority,
  finishGatedProcess,
  waitForOwnedOutcome,
  type OwnedProcessDependencies,
} from '@/scripts/ci/disposable-lifecycle/owned-process';
import type {
  GroupLookup,
  ProcessIdentity,
  ProcessLookup,
} from '@/scripts/ci/disposable-lifecycle/types';

type FixtureDirectory = {
  readonly path: string;
  device: bigint | undefined;
  inode: bigint | undefined;
  readonly allowedBasenames: Set<string>;
};

type FixtureChild = {
  readonly child: ChildProcess;
  identity: ProcessIdentity | undefined;
};

type AuthorizedFixtureChild = Readonly<{
  child: ChildProcess;
  identity: ProcessIdentity;
}>;

type FixtureSignal = 'SIGHUP' | 'SIGINT' | 'SIGTERM';

type FixtureSignalSource = Readonly<{
  on: (signal: FixtureSignal, listener: () => void) => void;
  off: (signal: FixtureSignal, listener: () => void) => void;
}>;

type OwnedFixtureOptions = Readonly<{
  timeoutMs?: number;
  signalSource?: FixtureSignalSource;
  groupSignal?: (processGroupId: number, signal: NodeJS.Signals) => void;
}>;

export type IdentityMutation = (identity: ProcessIdentity) => ProcessIdentity;

export function fixtureInventory(): readonly string[] {
  return readdirSync('/tmp')
    .filter(
      (basename) =>
        basename.startsWith('casn-quality-regression-') ||
        basename.startsWith('casn-gate-fixture-'),
    )
    .map((basename) => {
      const stat = lstatSync(join('/tmp', basename), { bigint: true });
      return `${basename}\t${stat.dev.toString(10)}\t${stat.ino.toString(10)}`;
    })
    .sort();
}

export function sameIdentity(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return (
    left.pid === right.pid &&
    left.startTime === right.startTime &&
    left.parentPid === right.parentPid &&
    left.processGroupId === right.processGroupId &&
    left.sessionId === right.sessionId
  );
}

function isLiveFixtureChild(child: ChildProcess): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

function isExpectedFixtureAnchor(child: ChildProcess, identity: ProcessIdentity): boolean {
  return (
    isLiveFixtureChild(child) &&
    identity.pid === child.pid &&
    identity.parentPid === process.pid &&
    identity.pid === identity.processGroupId &&
    identity.pid === identity.sessionId
  );
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

async function waitForFixtureChildClose(child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (child.exitCode === null && child.signalCode === null) {
    if (Date.now() >= deadline) {
      throw new Error(`fixture child ${child.pid ?? 'unknown'} did not close within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForFixtureProcessAbsence(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lookup = lookupProcess(pid);
  while (lookup.kind !== 'absent') {
    if (Date.now() >= deadline) {
      const detail = lookup.kind === 'unknown' ? `unknown:${lookup.reason}` : lookup.kind;
      let procDetail = 'proc-present';
      try {
        lstatSync(`/proc/${pid}`);
        readFileSync(`/proc/${pid}/stat`, 'utf8');
      } catch (error: unknown) {
        procDetail = error instanceof Error && 'code' in error ? String(error.code) : String(error);
      }
      throw new Error(`fixture PID ${pid} absence remained ${detail} (${procDetail})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    lookup = lookupProcess(pid);
  }
}

export async function waitForFixtureFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) {
      throw new Error(`fixture file ${path} was not created within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function captureOwnedGroupMembers(
  anchor: ProcessIdentity,
  timeoutMs: number,
): Promise<readonly ProcessIdentity[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const group = lookupGroup(
      anchor.processGroupId,
      anchor.sessionId,
      undefined,
      new Set([anchor.pid]),
    );
    if (group.kind === 'unknown') {
      throw new Error(`fixture group lookup was unknown: ${group.reason}`);
    }
    if (group.kind === 'present') {
      return group.members.map((member) => Object.freeze({ ...member }));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`fixture group had no target member within ${timeoutMs}ms`);
}

export async function waitForFixtureProcessState(
  identity: ProcessIdentity,
  expectedState: 'T',
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lookup = lookupProcess(identity.pid);
    if (lookup.kind === 'unknown') {
      throw new Error(`fixture process lookup was unknown: ${lookup.reason}`);
    }
    if (
      lookup.kind === 'present' &&
      sameIdentity(lookup.identity, identity) &&
      lookup.state === expectedState
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`fixture process ${identity.pid} did not reach state ${expectedState}`);
}

export async function expectStableOwnedAbsence(
  anchor: ProcessIdentity,
  members: readonly ProcessIdentity[],
): Promise<void> {
  for (let observation = 0; observation < 5; observation += 1) {
    for (const identity of [anchor, ...members]) {
      expect(lookupProcess(identity.pid)).toEqual({ kind: 'absent' });
    }
    expect(lookupGroup(anchor.processGroupId, anchor.sessionId)).toEqual({ kind: 'absent' });
    if (observation < 4) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

export class OwnedFixture {
  private readonly roots: OwnedRoot[] = [];
  private readonly directories: FixtureDirectory[] = [];
  private readonly children: FixtureChild[] = [];
  private readonly groupSignal: (processGroupId: number, signal: NodeJS.Signals) => void;
  private cleanupInProgress: Promise<void> | undefined;

  constructor(options: Pick<OwnedFixtureOptions, 'groupSignal'> = {}) {
    this.groupSignal =
      options.groupSignal ??
      ((processGroupId, signal) => {
        process.kill(-processGroupId, signal);
      });
  }

  createRoot(): OwnedRoot {
    const root = createOwnedRoot();
    this.roots.push(root);
    return root;
  }

  createDirectory(): string {
    const path = mkdtempSync('/tmp/casn-gate-fixture-');
    const directory: FixtureDirectory = {
      path,
      device: undefined,
      inode: undefined,
      allowedBasenames: new Set(),
    };
    this.directories.push(directory);
    const stat = lstatSync(path, { bigint: true });
    directory.device = stat.dev;
    directory.inode = stat.ino;
    return path;
  }

  absentFile(directoryPath: string, basename: string): string {
    const directory = this.directories.find((candidate) => candidate.path === directoryPath);
    if (directory === undefined || basename === '' || basename.includes('/')) {
      throw new Error('fixture file must use a captured directory and direct basename');
    }
    directory.allowedBasenames.add(basename);
    return join(directoryPath, basename);
  }

  captureChild(child: ChildProcess): void {
    const captured: FixtureChild = { child, identity: undefined };
    this.children.push(captured);
    if (child.pid === undefined) {
      return;
    }
    const lookup = lookupProcess(child.pid);
    if (lookup.kind === 'present' && isExpectedFixtureAnchor(child, lookup.identity)) {
      captured.identity = Object.freeze({ ...lookup.identity });
    }
  }

  latestChild(): AuthorizedFixtureChild {
    const captured = [...this.children].reverse().find((candidate) => candidate.identity !== undefined);
    if (captured?.identity === undefined) {
      throw new Error('fixture has no captured child');
    }
    return { child: captured.child, identity: captured.identity };
  }

  private async cleanupChild(captured: FixtureChild): Promise<void> {
    const failures: unknown[] = [];
    const pid = captured.child.pid;
    if (captured.identity !== undefined && isLiveFixtureChild(captured.child)) {
      const lookup = lookupProcess(captured.identity.pid);
      if (
        lookup.kind === 'present' &&
        sameIdentity(lookup.identity, captured.identity) &&
        isExpectedFixtureAnchor(captured.child, lookup.identity)
      ) {
        try {
          this.groupSignal(captured.identity.processGroupId, 'SIGKILL');
        } catch (error: unknown) {
          if (!isErrnoCode(error, 'ESRCH')) {
            failures.push(error);
          }
        }
      }
    }
    try {
      await waitForFixtureChildClose(captured.child, 2_000);
    } catch (error: unknown) {
      failures.push(error);
    }
    if (pid !== undefined) {
      try {
        await waitForFixtureProcessAbsence(pid, 2_000);
      } catch (error: unknown) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `fixture child ${pid ?? 'unknown'} cleanup failed`);
    }
  }

  private cleanupRoot(root: OwnedRoot): void {
    if (!existsSync(root.path)) {
      return;
    }
    const removal = removeOwnedRoot(root);
    if (removal.kind === 'failed') {
      throw new Error(`fixture root cleanup failed: ${removal.reason}`);
    }
  }

  private cleanupDirectory(directory: FixtureDirectory): void {
    if (!existsSync(directory.path)) {
      return;
    }
    if (directory.device === undefined || directory.inode === undefined) {
      throw new Error('fixture directory identity was not captured');
    }
    const stat = lstatSync(directory.path, { bigint: true });
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.dev !== directory.device ||
      stat.ino !== directory.inode
    ) {
      throw new Error('fixture directory identity changed');
    }
    const entries = readdirSync(directory.path);
    const unexpected = entries.find((entry) => !directory.allowedBasenames.has(entry));
    if (unexpected !== undefined) {
      throw new Error(`fixture directory contains an unauthorized entry: ${unexpected}`);
    }
    for (const entry of entries) {
      const path = join(directory.path, entry);
      const child = lstatSync(path);
      if (!child.isFile() || child.isSymbolicLink()) {
        throw new Error(`fixture directory contains an unexpected entry: ${entry}`);
      }
      unlinkSync(path);
    }
    rmdirSync(directory.path);
  }

  private async performCleanup(): Promise<void> {
    const failures: unknown[] = [];
    for (const captured of [...this.children].reverse()) {
      try {
        await this.cleanupChild(captured);
        this.children.splice(this.children.indexOf(captured), 1);
      } catch (error: unknown) {
        failures.push(error);
      }
    }
    for (const root of [...this.roots].reverse()) {
      try {
        this.cleanupRoot(root);
        this.roots.splice(this.roots.indexOf(root), 1);
      } catch (error: unknown) {
        failures.push(error);
      }
    }
    for (const directory of [...this.directories].reverse()) {
      try {
        this.cleanupDirectory(directory);
        this.directories.splice(this.directories.indexOf(directory), 1);
      } catch (error: unknown) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `${failures.length} fixture cleanup operation(s) failed`);
    }
  }

  cleanup(): Promise<void> {
    if (this.cleanupInProgress !== undefined) {
      return this.cleanupInProgress;
    }
    const cleanup = this.performCleanup();
    this.cleanupInProgress = cleanup;
    void cleanup.then(
      () => {
        this.cleanupInProgress = undefined;
      },
      () => {
        this.cleanupInProgress = undefined;
      },
    );
    return cleanup;
  }
}

export function fixtureDependencies(
  fixture: OwnedFixture,
  options: Readonly<{
    lookupProcess?: (pid: number) => ProcessLookup;
    lookupGroup?: (
      processGroupId: number,
      sessionId: number,
      excludedPids: ReadonlySet<number>,
    ) => GroupLookup;
    signal?: (pid: number, signal: NodeJS.Signals) => void;
    observeSpawn?: (child: ChildProcess) => void;
    gateEnvironment?: Readonly<Record<string, string>>;
    waitingTimeoutMs?: number;
    unreleasedExitTimeoutMs?: number;
    now?: () => number;
    wait?: (milliseconds: number) => Promise<void>;
  }> = {},
): OwnedProcessDependencies {
  return {
    lookupProcess: options.lookupProcess ?? lookupProcess,
    lookupGroup:
      options.lookupGroup ??
      ((processGroupId, sessionId, excludedPids) =>
        lookupGroup(processGroupId, sessionId, undefined, excludedPids)),
    signal:
      options.signal ??
      ((pid, signal) => {
        process.kill(pid, signal);
      }),
    observeSpawn: options.observeSpawn ?? ((child) => fixture.captureChild(child)),
    gateEnvironment:
      options.gateEnvironment === undefined
        ? {}
        : { CASN_LIFECYCLE_TEST_GATE_MODE: '1', ...options.gateEnvironment },
    waitingTimeoutMs: options.waitingTimeoutMs ?? 1_000,
    unreleasedExitTimeoutMs: options.unreleasedExitTimeoutMs ?? 3_000,
    now: options.now ?? (() => performance.now()),
    wait:
      options.wait ??
      (async (milliseconds) => {
        await new Promise((resolve) => setTimeout(resolve, milliseconds));
      }),
  };
}

export function withDeadlineActors(
  dependencies: OwnedProcessDependencies,
  now: () => number,
): OwnedProcessDependencies {
  return {
    ...dependencies,
    now,
    wait: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

export function interceptMessageSettlement(
  child: ChildProcess,
  messageType: 'finish',
  onSettlement: () => void,
): () => void {
  const originalSend = child.send;
  const interceptedSend = ((...input: readonly unknown[]) => {
    const [message, ...rest] = input;
    const callbackIndex = rest.findIndex((entry) => typeof entry === 'function');
    if (
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === messageType &&
      callbackIndex >= 0
    ) {
      const callback = rest[callbackIndex] as (...args: readonly unknown[]) => void;
      rest[callbackIndex] = (...args: readonly unknown[]) => {
        onSettlement();
        callback(...args);
      };
    }
    return Reflect.apply(originalSend, child, [message, ...rest]);
  }) as ChildProcess['send'];
  child.send = interceptedSend;
  return () => {
    child.send = originalSend;
  };
}

export function finalizeTestActors(
  overrides: Partial<FinalizeTestActors> = {},
): FinalizeTestActors {
  return {
    assertOwnedProcess: assertOwnedProcessAuthority,
    lookupProcess,
    lookupGroup: (processGroupId, sessionId, excludedPids) =>
      lookupGroup(processGroupId, sessionId, undefined, excludedPids),
    now: Date.now,
    wait: async (milliseconds) => {
      await new Promise((resolve) => setTimeout(resolve, milliseconds));
    },
    signalGroup: (processGroupId, signal) => {
      process.kill(-processGroupId, signal);
    },
    finishCooperative: async (owned, timeoutMs) => {
      await waitForOwnedOutcome(owned, timeoutMs);
      await finishGatedProcess(owned, timeoutMs);
    },
    reapEscalated: async (owned, timeoutMs) => {
      await waitForFixtureChildClose(owned.child, timeoutMs);
    },
    removeRoot: removeOwnedRoot,
    rootPathIsAbsent: (path) => !existsSync(path),
    ...overrides,
  };
}

const fixtureSignals: readonly FixtureSignal[] = ['SIGHUP', 'SIGINT', 'SIGTERM'];
const defaultFixtureTimeoutMs = 10_000;

function defaultFixtureSignalSource(): FixtureSignalSource {
  return {
    on: (signal, listener) => {
      process.on(signal, listener);
    },
    off: (signal, listener) => {
      process.off(signal, listener);
    },
  };
}

export async function withOwnedFixture<T>(
  run: (fixture: OwnedFixture, interruption: AbortSignal) => Promise<T>,
  options: OwnedFixtureOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? defaultFixtureTimeoutMs;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 2_147_483_647
  ) {
    throw new Error('fixture timeout must be an integer from 1 through 2147483647ms');
  }

  const fixture = new OwnedFixture({ groupSignal: options.groupSignal });
  const controller = new AbortController();
  const signalSource = options.signalSource ?? defaultFixtureSignalSource();
  let rejectInterruption: (failure: Error) => void = () => undefined;
  const interruption = new Promise<never>((_resolve, reject) => {
    rejectInterruption = reject;
  });
  const interrupt = (failure: Error): void => {
    if (controller.signal.aborted) {
      return;
    }
    rejectInterruption(failure);
    controller.abort(failure);
  };
  const signalListeners = fixtureSignals.map((signal) => {
    const listener = (): void => interrupt(new Error(`fixture interrupted by ${signal}`));
    signalSource.on(signal, listener);
    return { signal, listener };
  });
  const timer = setTimeout(
    () => interrupt(new Error(`fixture deadline exceeded after ${timeoutMs}ms`)),
    timeoutMs,
  );

  const execution = await Promise.race([run(fixture, controller.signal), interruption]).then(
    (value) => ({ kind: 'returned' as const, value }),
    (error: unknown) => ({ kind: 'failed' as const, error }),
  );
  clearTimeout(timer);
  for (const { signal, listener } of signalListeners) {
    signalSource.off(signal, listener);
  }

  let cleanupFailure: unknown;
  try {
    await fixture.cleanup();
  } catch (error: unknown) {
    cleanupFailure = error;
  }

  if (execution.kind === 'failed') {
    if (cleanupFailure !== undefined) {
      const runMessage = execution.error instanceof Error ? execution.error.message : 'unknown test failure';
      const cleanupMessage =
        cleanupFailure instanceof Error ? cleanupFailure.message : 'unknown cleanup failure';
      throw new AggregateError(
        [execution.error, cleanupFailure],
        `test failed (${runMessage}) and fixture cleanup failed (${cleanupMessage})`,
      );
    }
    throw execution.error;
  }
  if (cleanupFailure !== undefined) {
    throw cleanupFailure;
  }
  return execution.value;
}
