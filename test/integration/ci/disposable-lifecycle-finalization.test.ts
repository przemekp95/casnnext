/** @jest-environment node */
import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

import {
  createFinalizeOwnedRunForTests,
  finalizeOwnedRun,
  type FinalizeTestActors,
} from '@/scripts/ci/disposable-lifecycle/finalize';
import { lookupGroup, lookupProcess } from '@/scripts/ci/disposable-lifecycle/proc';
import {
  finishGatedProcess,
  reapEscalatedOwnedProcess,
  releaseGatedProcess,
  spawnGatedProcess,
  waitForOwnedOutcome,
} from '@/scripts/ci/disposable-lifecycle/owned-process';
import type { ProcessIdentity } from '@/scripts/ci/disposable-lifecycle/types';

import {
  sameIdentity,
  waitForFixtureFile,
  captureOwnedGroupMembers,
  expectStableOwnedAbsence,
  fixtureDependencies,
  finalizeTestActors,
  withOwnedFixture,
} from './disposable-lifecycle-fixture';

test(
  'keeps fake lookup evidence paired with an explicit fake signal actor',
  async () => {
    let anchor: ProcessIdentity | undefined;
    let members: readonly ProcessIdentity[] = [];

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const ready = fixture.absentFile(markerDirectory, 'fake-actor-ready');
      const term = fixture.absentFile(markerDirectory, 'fake-actor-term');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; process.on('SIGTERM', () => writeFileSync(process.env.TERM_MARKER, 'term')); writeFileSync(process.env.READY_MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { READY_MARKER: ready, TERM_MARKER: term },
        },
        fixtureDependencies(fixture),
      );
      await releaseGatedProcess(owned);
      await waitForFixtureFile(ready, 2_000);
      anchor = owned.anchor;
      members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      let clock = 0;
      let processLookups = 0;
      const signals: NodeJS.Signals[] = [];
      const actors = {
        assertOwnedProcess: () => undefined,
        lookupProcess: () => {
          processLookups += 1;
          return processLookups === 1
            ? { kind: 'present' as const, identity: owned.anchor, state: 'S' as const }
            : { kind: 'absent' as const };
        },
        lookupGroup: () => ({ kind: 'absent' as const }),
        now: () => clock,
        wait: async (milliseconds: number) => {
          clock += milliseconds;
        },
        signalGroup: (_processGroupId: number, signal: NodeJS.Signals) => {
          signals.push(signal);
        },
        finishCooperative: async () => undefined,
        reapEscalated: async () => undefined,
        removeRoot: () => ({ kind: 'removed' as const }),
        rootPathIsAbsent: () => true,
      } satisfies FinalizeTestActors;
      const testFinalize = createFinalizeOwnedRunForTests(actors);

      await expect(testFinalize(owned, 1_000)).resolves.toEqual({ kind: 'clean' });
      expect(signals).toEqual(['SIGTERM']);
      expect(existsSync(term)).toBe(false);
      expect(existsSync(root.path)).toBe(true);
      const lookup = lookupProcess(owned.anchor.pid);
      expect(lookup.kind).toBe('present');
      if (lookup.kind === 'present') {
        expect(sameIdentity(lookup.identity, owned.anchor)).toBe(true);
      }
    }, { timeoutMs: 15_000 });

    if (anchor === undefined) {
      throw new Error('fake-actor anchor was not captured');
    }
    await expectStableOwnedAbsence(anchor, members);
  },
  15_000,
);

test(
  'accepts group absence before the TERM deadline and rejects it at the boundary',
  async () => {
    let anchor: ProcessIdentity | undefined;
    let members: readonly ProcessIdentity[] = [];

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'deadline-ready');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );
      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      anchor = owned.anchor;
      members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      for (const [observedAt, expected] of [
        [99, { kind: 'clean' }],
        [
          100,
          {
            kind: 'failed',
            code: 70,
            diagnostics: ['TERM wait: absence observed at or after 100ms deadline'],
          },
        ],
      ] as const) {
        let clock = 0;
        let processLookups = 0;
        let groupLookups = 0;
        const testFinalize = createFinalizeOwnedRunForTests(
          finalizeTestActors({
            assertOwnedProcess: () => undefined,
            lookupProcess: () => {
              processLookups += 1;
              return processLookups === 1
                ? { kind: 'present', identity: owned.anchor, state: 'S' }
                : { kind: 'absent' };
            },
            lookupGroup: () => {
              groupLookups += 1;
              if (groupLookups === 1) {
                clock = observedAt;
              }
              return { kind: 'absent' };
            },
            now: () => clock,
            wait: async (milliseconds) => {
              clock += milliseconds;
            },
            signalGroup: () => undefined,
            finishCooperative: async () => undefined,
            reapEscalated: async () => undefined,
            removeRoot: () => ({ kind: 'removed' }),
            rootPathIsAbsent: () => true,
          }),
        );

        await expect(testFinalize(owned, 100)).resolves.toEqual(expected);
      }
    }, { timeoutMs: 15_000 });

    if (anchor === undefined) {
      throw new Error('deadline fixture anchor was not captured');
    }
    await expectStableOwnedAbsence(anchor, members);
  },
  15_000,
);

test(
  'rejects an exact anchor identity returned at the signal deadline',
  async () => {
    let anchor: ProcessIdentity | undefined;
    let members: readonly ProcessIdentity[] = [];

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'identity-deadline-ready');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );
      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      anchor = owned.anchor;
      members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      let clock = 0;
      let processLookups = 0;
      const signals: NodeJS.Signals[] = [];
      const testFinalize = createFinalizeOwnedRunForTests(
        finalizeTestActors({
          assertOwnedProcess: () => undefined,
          lookupProcess: () => {
            processLookups += 1;
            if (processLookups === 1) {
              clock = 100;
              return { kind: 'present', identity: owned.anchor, state: 'S' };
            }
            return { kind: 'absent' };
          },
          lookupGroup: () => ({ kind: 'absent' }),
          now: () => clock,
          wait: async (milliseconds) => {
            clock += milliseconds;
          },
          signalGroup: (_processGroupId, signal) => {
            signals.push(signal);
          },
          finishCooperative: async () => undefined,
          reapEscalated: async () => undefined,
          removeRoot: () => ({ kind: 'removed' }),
          rootPathIsAbsent: () => true,
        }),
      );

      await expect(testFinalize(owned, 100)).resolves.toEqual({
        kind: 'failed',
        code: 70,
        diagnostics: ['TERM: identity observed at or after 100ms deadline'],
      });
      expect(signals).toEqual([]);
    }, { timeoutMs: 15_000 });

    if (anchor === undefined) {
      throw new Error('identity deadline anchor was not captured');
    }
    await expectStableOwnedAbsence(anchor, members);
  },
  15_000,
);

test(
  'rejects complete group absence returned at the KILL deadline',
  async () => {
    let anchor: ProcessIdentity | undefined;
    let members: readonly ProcessIdentity[] = [];

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'kill-deadline-ready');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );
      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      anchor = owned.anchor;
      members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      let clock = 0;
      let processLookups = 0;
      const testFinalize = createFinalizeOwnedRunForTests(
        finalizeTestActors({
          assertOwnedProcess: () => undefined,
          lookupProcess: () => {
            processLookups += 1;
            return processLookups <= 2
              ? { kind: 'present', identity: owned.anchor, state: 'S' }
              : { kind: 'absent' };
          },
          lookupGroup: (_processGroupId, _sessionId, excludedPids) => {
            if (excludedPids.size > 0) {
              return { kind: 'present', members };
            }
            clock = 200;
            return { kind: 'absent' };
          },
          now: () => clock,
          wait: async (milliseconds) => {
            clock += milliseconds;
          },
          signalGroup: () => undefined,
          finishCooperative: async () => undefined,
          reapEscalated: async () => undefined,
          removeRoot: () => ({ kind: 'removed' }),
          rootPathIsAbsent: () => true,
        }),
      );

      await expect(testFinalize(owned, 100)).resolves.toEqual({
        kind: 'failed',
        code: 70,
        diagnostics: ['KILL absence: absence observed at or after 100ms deadline'],
      });
    }, { timeoutMs: 15_000 });

    if (anchor === undefined) {
      throw new Error('KILL deadline anchor was not captured');
    }
    await expectStableOwnedAbsence(anchor, members);
  },
  15_000,
);

test(
  'stops after anchor absence is returned at the KILL deadline',
  async () => {
    let anchor: ProcessIdentity | undefined;
    let members: readonly ProcessIdentity[] = [];

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'kill-anchor-deadline-ready');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );
      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      anchor = owned.anchor;
      members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      let clock = 0;
      let processLookups = 0;
      let fullGroupLookups = 0;
      const testFinalize = createFinalizeOwnedRunForTests(
        finalizeTestActors({
          assertOwnedProcess: () => undefined,
          lookupProcess: () => {
            processLookups += 1;
            if (processLookups <= 2) {
              return { kind: 'present', identity: owned.anchor, state: 'S' };
            }
            clock = 200;
            return { kind: 'absent' };
          },
          lookupGroup: (_processGroupId, _sessionId, excludedPids) => {
            if (excludedPids.size > 0) {
              return { kind: 'present', members };
            }
            fullGroupLookups += 1;
            return { kind: 'absent' };
          },
          now: () => clock,
          wait: async (milliseconds) => {
            clock += milliseconds;
          },
          signalGroup: () => undefined,
          finishCooperative: async () => undefined,
          reapEscalated: async () => undefined,
          removeRoot: () => ({ kind: 'removed' }),
          rootPathIsAbsent: () => true,
        }),
      );

      await expect(testFinalize(owned, 100)).resolves.toEqual({
        kind: 'failed',
        code: 70,
        diagnostics: ['KILL absence: absence observed at or after 100ms deadline'],
      });
      expect(fullGroupLookups).toBe(0);
    }, { timeoutMs: 15_000 });

    if (anchor === undefined) {
      throw new Error('KILL anchor deadline identity was not captured');
    }
    await expectStableOwnedAbsence(anchor, members);
  },
  15_000,
);

test(
  'accepts five absent stabilization observations completed at 500ms',
  async () => {
    let anchor: ProcessIdentity | undefined;
    let members: readonly ProcessIdentity[] = [];

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'stabilization-late-success-ready');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );
      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      anchor = owned.anchor;
      members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      let clock = 0;
      let processLookups = 0;
      let fullGroupLookups = 0;
      const testFinalize = createFinalizeOwnedRunForTests(
        finalizeTestActors({
          assertOwnedProcess: () => undefined,
          lookupProcess: () => {
            processLookups += 1;
            return processLookups === 1
              ? { kind: 'present', identity: owned.anchor, state: 'S' }
              : { kind: 'absent' };
          },
          lookupGroup: (_processGroupId, _sessionId, excludedPids) => {
            if (excludedPids.size === 0) {
              fullGroupLookups += 1;
              if (fullGroupLookups === 5) {
                clock = 500;
              }
            }
            return { kind: 'absent' };
          },
          now: () => clock,
          wait: async (milliseconds) => {
            clock += milliseconds;
          },
          signalGroup: () => undefined,
          finishCooperative: async () => undefined,
          reapEscalated: async () => undefined,
          removeRoot: () => ({ kind: 'removed' }),
          rootPathIsAbsent: () => true,
        }),
      );

      await expect(testFinalize(owned, 100)).resolves.toEqual({ kind: 'clean' });
      expect(fullGroupLookups).toBe(5);
    }, { timeoutMs: 15_000 });

    if (anchor === undefined) {
      throw new Error('late-success stabilization anchor was not captured');
    }
    await expectStableOwnedAbsence(anchor, members);
  },
  15_000,
);

test(
  'rejects absence returned at the independent stabilization deadline',
  async () => {
    let anchor: ProcessIdentity | undefined;
    let members: readonly ProcessIdentity[] = [];

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'stabilization-deadline-ready');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );
      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      anchor = owned.anchor;
      members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      let clock = 0;
      let processLookups = 0;
      let fullGroupLookups = 0;
      const testFinalize = createFinalizeOwnedRunForTests(
        finalizeTestActors({
          assertOwnedProcess: () => undefined,
          lookupProcess: () => {
            processLookups += 1;
            return processLookups === 1
              ? { kind: 'present', identity: owned.anchor, state: 'S' }
              : { kind: 'absent' };
          },
          lookupGroup: (_processGroupId, _sessionId, excludedPids) => {
            if (excludedPids.size === 0) {
              fullGroupLookups += 1;
              if (fullGroupLookups === 3) {
                clock = 1_000;
              }
            }
            return { kind: 'absent' };
          },
          now: () => clock,
          wait: async (milliseconds) => {
            clock += milliseconds;
          },
          signalGroup: () => undefined,
          finishCooperative: async () => undefined,
          reapEscalated: async () => undefined,
          removeRoot: () => ({ kind: 'removed' }),
          rootPathIsAbsent: () => true,
        }),
      );

      await expect(testFinalize(owned, 100)).resolves.toEqual({
        kind: 'failed',
        code: 70,
        diagnostics: ['stabilization: absence observed at or after 1000ms deadline'],
      });
      expect(fullGroupLookups).toBe(3);
    }, { timeoutMs: 15_000 });

    if (anchor === undefined) {
      throw new Error('stabilization deadline anchor was not captured');
    }
    await expectStableOwnedAbsence(anchor, members);
  },
  15_000,
);

test(
  'rejects cooperative group absence returned after the private finish deadline',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      let delayed = false;
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: ['-e', 'process.exitCode=0'],
          env: {},
        },
        fixtureDependencies(fixture, {
          lookupGroup: (processGroupId, sessionId, excludedPids) => {
            if (!delayed) {
              delayed = true;
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
            }
            return lookupGroup(processGroupId, sessionId, undefined, excludedPids);
          },
        }),
      );
      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 2_000)).toEqual({ kind: 'exit', code: 0 });

      await expect(finishGatedProcess(owned, 10)).rejects.toMatchObject({
        exitCode: 70,
        message: 'group absence: absence observed at or after 10ms deadline',
      });
      expect(existsSync(root.path)).toBe(true);
    }),
  15_000,
);

test(
  'rejects cooperative anchor identity returned after the private finish deadline',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      let processLookups = 0;
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: ['-e', 'process.exitCode=0'],
          env: {},
        },
        fixtureDependencies(fixture, {
          lookupProcess: (pid) => {
            processLookups += 1;
            const lookup = lookupProcess(pid);
            if (processLookups === 3) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
            }
            return lookup;
          },
          lookupGroup: () => ({ kind: 'absent' }),
        }),
      );
      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 2_000)).toEqual({ kind: 'exit', code: 0 });

      await expect(finishGatedProcess(owned, 10)).rejects.toMatchObject({
        exitCode: 70,
        message: 'group absence: anchor identity observed at or after 10ms deadline',
      });
      expect(existsSync(root.path)).toBe(true);
    }),
  15_000,
);

test(
  'rejects escalated anchor absence returned after the private reap deadline',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'private-reap-deadline-ready');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; process.on('SIGTERM', () => undefined); writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture, {
          lookupProcess: (pid) => {
            const lookup = lookupProcess(pid);
            if (lookup.kind === 'absent') {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 75);
            }
            return lookup;
          },
        }),
      );
      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      const members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      await expect(finalizeOwnedRun(owned, 50)).resolves.toEqual({
        kind: 'failed',
        code: 70,
        diagnostics: ['gate absence: absence observed at or after 50ms deadline'],
      });
      expect(existsSync(root.path)).toBe(true);
      await expectStableOwnedAbsence(owned.anchor, members);
    }, { timeoutMs: 15_000 }),
  15_000,
);

test(
  'rejects registered child close observed after the escalation reap deadline despite signalCode',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      let reapPhase = false;
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: ['-e', 'setInterval(() => undefined, 1000)'],
          env: {},
        },
        fixtureDependencies(fixture, {
          lookupProcess: (pid) => reapPhase ? { kind: 'absent' } : lookupProcess(pid),
        }),
      );
      const stdout = owned.child.stdout;
      const stderr = owned.child.stderr;
      if (stdout === null || stderr === null) {
        throw new Error('fixture gate capture streams were unavailable');
      }
      const stdoutClosed = new Promise<void>((resolve) => stdout.once('close', resolve));
      const stderrClosed = new Promise<void>((resolve) => stderr.once('close', resolve));
      stdout.destroy();
      stderr.destroy();
      await Promise.all([stdoutClosed, stderrClosed]);

      Object.defineProperty(owned.child, 'signalCode', {
        configurable: true,
        enumerable: true,
        value: 'SIGKILL',
        writable: true,
      });
      reapPhase = true;
      const lateClose = new Promise<void>((resolve) => {
        setTimeout(() => {
          owned.child.emit('close', null, 'SIGKILL');
          resolve();
        }, 25);
      });

      try {
        await expect(reapEscalatedOwnedProcess(owned, 10)).rejects.toMatchObject({
          exitCode: 124,
          message: 'escalated gate reap: timed out after 10ms',
        });
      } finally {
        await lateClose;
        Object.defineProperty(owned.child, 'signalCode', {
          configurable: true,
          enumerable: true,
          value: null,
          writable: true,
        });
      }

      expect(existsSync(root.path)).toBe(true);
    }),
  15_000,
);

test(
  'rejects registered child close observed exactly at the escalation reap deadline',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      let reapPhase = false;
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: ['-e', 'setInterval(() => undefined, 1000)'],
          env: {},
        },
        fixtureDependencies(fixture, {
          lookupProcess: (pid) => reapPhase ? { kind: 'absent' } : lookupProcess(pid),
        }),
      );
      const stdout = owned.child.stdout;
      const stderr = owned.child.stderr;
      if (stdout === null || stderr === null) {
        throw new Error('fixture gate capture streams were unavailable');
      }
      const stdoutClosed = new Promise<void>((resolve) => stdout.once('close', resolve));
      const stderrClosed = new Promise<void>((resolve) => stderr.once('close', resolve));
      stdout.destroy();
      stderr.destroy();
      await Promise.all([stdoutClosed, stderrClosed]);

      reapPhase = true;
      jest.useFakeTimers();
      const clock = jest
        .spyOn(performance, 'now')
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0)
        .mockReturnValue(10);
      try {
        setTimeout(() => owned.child.emit('close', null, 'SIGKILL'), 10);
        const reap = reapEscalatedOwnedProcess(owned, 10);
        const expectation = expect(reap).rejects.toMatchObject({
          exitCode: 124,
          message: 'escalated gate reap: timed out after 10ms',
        });

        await jest.advanceTimersByTimeAsync(10);
        await expectation;
      } finally {
        clock.mockRestore();
        jest.useRealTimers();
      }

      expect(existsSync(root.path)).toBe(true);
    }),
  15_000,
);
