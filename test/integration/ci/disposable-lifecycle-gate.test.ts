/** @jest-environment node */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';

import { lookupProcess } from '@/scripts/ci/disposable-lifecycle/proc';
import { removeOwnedRoot } from '@/scripts/ci/disposable-lifecycle/owned-root';
import {
  finishGatedProcess,
  releaseGatedProcess,
  spawnGatedProcess,
  waitForOwnedOutcome,
} from '@/scripts/ci/disposable-lifecycle/owned-process';

import {
  type IdentityMutation,
  fixtureDependencies,
  withDeadlineActors,
  interceptMessageSettlement,
  withOwnedFixture,
} from './disposable-lifecycle-fixture';

test(
  'keeps the target behind the parent-owned gate until release',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'released');
      const owned = await spawnGatedProcess({
        root,
        command: '/bin/sh',
        args: [
          '-c',
          'printf %s released > "$MARKER"',
        ],
        env: { MARKER: marker },
      }, fixtureDependencies(fixture));

      expect(owned.anchor.parentPid).toBe(process.pid);
      expect(owned.anchor.pid).toBe(owned.anchor.processGroupId);
      expect(owned.anchor.pid).toBe(owned.anchor.sessionId);
      expect(existsSync(marker)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(existsSync(marker)).toBe(false);
      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 5_000)).toEqual({ kind: 'exit', code: 0 });
      expect(readFileSync(marker, 'utf8')).toBe('released');
      await finishGatedProcess(owned, 5_000);
      expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
    }),
  15_000,
);

test(
  'kills an exact captured anchor when registration stalls before waiting',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'not-launched');
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];

      await expect(
        spawnGatedProcess(
          {
            root,
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'bad')",
            ],
            env: { MARKER: marker },
          },
          fixtureDependencies(fixture, {
            gateEnvironment: { CASN_LIFECYCLE_TEST_GATE_WAITING_DELAY_MS: '5000' },
            waitingTimeoutMs: 100,
            unreleasedExitTimeoutMs: 1_000,
            signal: (pid, signal) => {
              signals.push({ pid, signal });
              process.kill(pid, signal);
            },
          }),
        ),
      ).rejects.toMatchObject({
        exitCode: 124,
        message: expect.stringContaining('gate waiting'),
      });

      const captured = fixture.latestChild();
      expect(signals).toEqual([{ pid: captured.identity.pid, signal: 'SIGKILL' }]);
      expect(lookupProcess(captured.identity.pid)).toEqual({ kind: 'absent' });
      expect(existsSync(marker)).toBe(false);
    }),
  15_000,
);

test(
  'self-expires and reaps without signaling when anchor identity changes before release',
  async () => {
    const fixtureGroupSignals: Array<
      Readonly<{ processGroupId: number; signal: NodeJS.Signals }>
    > = [];
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'not-launched');
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];
      let lookupCount = 0;
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'bad')",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture, {
          lookupProcess: (pid) => {
            const actual = lookupProcess(pid);
            if (actual.kind !== 'present') {
              return actual;
            }
            lookupCount += 1;
            return lookupCount === 1
              ? actual
              : {
                  ...actual,
                  identity: { ...actual.identity, startTime: actual.identity.startTime + 1n },
                };
          },
          signal: (pid, signal) => {
            signals.push({ pid, signal });
          },
        }),
      );

      await expect(releaseGatedProcess(owned)).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('self-expired and was reaped'),
      });
      const captured = fixture.latestChild();
      expect(captured.child.exitCode).toBe(124);
      expect(signals).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    }, {
      groupSignal: (processGroupId, signal) => {
        fixtureGroupSignals.push({ processGroupId, signal });
        process.kill(-processGroupId, signal);
      },
    });
    expect(fixtureGroupSignals).toEqual([]);
  },
  15_000,
);

test(
  'fails pre-registration cleanup without signaling a reused PID identity',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'not-launched');
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];
      let lookupCount = 0;

      await expect(
        spawnGatedProcess(
          {
            root,
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'bad')",
            ],
            env: { MARKER: marker },
          },
          fixtureDependencies(fixture, {
            gateEnvironment: { CASN_LIFECYCLE_TEST_GATE_WAITING_DELAY_MS: '5000' },
            waitingTimeoutMs: 100,
            unreleasedExitTimeoutMs: 3_000,
            lookupProcess: (pid) => {
              const actual = lookupProcess(pid);
              if (actual.kind !== 'present') {
                return actual;
              }
              lookupCount += 1;
              if (lookupCount === 1) {
                return actual;
              }
              return {
                ...actual,
                identity: { ...actual.identity, startTime: actual.identity.startTime + 1n },
              };
            },
            signal: (pid, signal) => {
              signals.push({ pid, signal });
            },
          }),
        ),
      ).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('identity changed'),
      });

      expect(signals).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    }),
  15_000,
);

test.each(['absent', 'unknown'] as const)(
  'self-expires and reaps without signaling when the release lookup becomes %s',
  async (releaseLookup) => {
    const fixtureGroupSignals: Array<
      Readonly<{ processGroupId: number; signal: NodeJS.Signals }>
    > = [];
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'not-launched');
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];
      let lookupCount = 0;
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'bad')",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture, {
          lookupProcess: (pid) => {
            lookupCount += 1;
            if (lookupCount === 1) {
              return lookupProcess(pid);
            }
            return releaseLookup === 'absent'
              ? { kind: 'absent' }
              : { kind: 'unknown', reason: 'injected-release-unknown' };
          },
          signal: (pid, signal) => {
            signals.push({ pid, signal });
          },
        }),
      );

      await expect(releaseGatedProcess(owned)).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('self-expired and was reaped'),
      });
      const captured = fixture.latestChild();
      expect(captured.child.exitCode).toBe(124);
      expect(signals).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    }, {
      groupSignal: (processGroupId, signal) => {
        fixtureGroupSignals.push({ processGroupId, signal });
        process.kill(-processGroupId, signal);
      },
    });
    expect(fixtureGroupSignals).toEqual([]);
  },
  15_000,
);

test(
  'reaps a gate that has already self-expired before release without signaling',
  async () => {
    const fixtureGroupSignals: Array<
      Readonly<{ processGroupId: number; signal: NodeJS.Signals }>
    > = [];
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];
      const owned = await spawnGatedProcess(
        { root, command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
        fixtureDependencies(fixture, {
          signal: (pid, signal) => {
            signals.push({ pid, signal });
          },
        }),
      );

      await new Promise((resolve) => setTimeout(resolve, 2_250));
      await expect(releaseGatedProcess(owned)).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('self-expired and was reaped'),
      });
      expect(fixture.latestChild().child.exitCode).toBe(124);
      expect(signals).toEqual([]);
    }, {
      groupSignal: (processGroupId, signal) => {
        fixtureGroupSignals.push({ processGroupId, signal });
        process.kill(-processGroupId, signal);
      },
    });
    expect(fixtureGroupSignals).toEqual([]);
  },
  15_000,
);

test(
  'retains cleanup failure when a disconnected release channel prevents registered close',
  async () => {
    const fixtureGroupSignals: Array<
      Readonly<{ processGroupId: number; signal: NodeJS.Signals }>
    > = [];
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];
      const owned = await spawnGatedProcess(
        { root, command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
        fixtureDependencies(fixture, {
          signal: (pid, signal) => {
            signals.push({ pid, signal });
          },
        }),
      );
      owned.child.disconnect();

      let releaseFailure: unknown;
      try {
        await releaseGatedProcess(owned);
      } catch (error: unknown) {
        releaseFailure = error;
      }
      expect(releaseFailure).toMatchObject({ exitCode: 70 });
      expect(releaseFailure).toBeInstanceOf(Error);
      if (!(releaseFailure instanceof Error)) {
        throw new Error('release failure was not an Error');
      }
      expect(fixture.latestChild().child.exitCode).toBe(124);
      expect(releaseFailure.message).toContain('retained cleanup failure');
      expect(signals).toEqual([]);
    }, {
      groupSignal: (processGroupId, signal) => {
        fixtureGroupSignals.push({ processGroupId, signal });
        process.kill(-processGroupId, signal);
      },
    });
    expect(fixtureGroupSignals).toEqual([]);
  },
  15_000,
);

test(
  'reports retained cleanup when a revoked release remains live after the self-expiry point',
  async () => {
    const fixtureGroupSignals: Array<
      Readonly<{ processGroupId: number; signal: NodeJS.Signals }>
    > = [];
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];
      let lookupCount = 0;
      const owned = await spawnGatedProcess(
        { root, command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
        fixtureDependencies(fixture, {
          gateEnvironment: { CASN_LIFECYCLE_TEST_GATE_HANG_AFTER_EXPIRY_MS: '5000' },
          lookupProcess: (pid) => {
            const actual = lookupProcess(pid);
            if (actual.kind !== 'present') {
              return actual;
            }
            lookupCount += 1;
            return lookupCount === 1
              ? actual
              : {
                  ...actual,
                  identity: { ...actual.identity, startTime: actual.identity.startTime + 1n },
                };
          },
          signal: (pid, signal) => {
            signals.push({ pid, signal });
          },
          unreleasedExitTimeoutMs: 2_300,
        }),
      );

      await expect(releaseGatedProcess(owned)).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('retained cleanup failure'),
      });
      const captured = fixture.latestChild();
      expect(captured.child.exitCode).toBeNull();
      expect(captured.child.signalCode).toBeNull();
      expect(signals).toEqual([]);
    }, {
      groupSignal: (processGroupId, signal) => {
        fixtureGroupSignals.push({ processGroupId, signal });
        process.kill(-processGroupId, signal);
      },
    });
    expect(fixtureGroupSignals).toHaveLength(1);
  },
  15_000,
);

test(
  'keeps an unknown initial lookup closed until self-expiry and reaps the anchor without signaling',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'not-launched');
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];

      await expect(
        spawnGatedProcess(
          {
            root,
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'bad')",
            ],
            env: { MARKER: marker },
          },
          fixtureDependencies(fixture, {
            lookupProcess: () => ({ kind: 'unknown', reason: 'injected-unknown' }),
            signal: (pid, signal) => {
              signals.push({ pid, signal });
            },
          }),
        ),
      ).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('self-expired and was reaped'),
      });

      const captured = fixture.latestChild();
      expect(captured.child.exitCode).toBe(124);
      expect(signals).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    }),
  15_000,
);

test(
  'keeps an absent initial lookup closed until self-expiry and reaps the anchor without signaling',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'not-launched');
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];

      await expect(
        spawnGatedProcess(
          {
            root,
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'bad')",
            ],
            env: { MARKER: marker },
          },
          fixtureDependencies(fixture, {
            lookupProcess: () => ({ kind: 'absent' }),
            signal: (pid, signal) => {
              signals.push({ pid, signal });
            },
          }),
        ),
      ).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('self-expired and was reaped'),
      });

      const captured = fixture.latestChild();
      expect(captured.child.exitCode).toBe(124);
      expect(signals).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    }),
  15_000,
);

test(
  'rejects a present lookup that does not identify the exact returned child PID',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'not-launched');
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];

      await expect(
        spawnGatedProcess(
          {
            root,
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'bad')",
            ],
            env: { MARKER: marker },
          },
          fixtureDependencies(fixture, {
            lookupProcess: (pid) => {
              const actual = lookupProcess(pid);
              if (actual.kind !== 'present') {
                return actual;
              }
              return {
                ...actual,
                identity: {
                  ...actual.identity,
                  pid: actual.identity.pid + 1,
                  processGroupId: actual.identity.pid + 1,
                  sessionId: actual.identity.pid + 1,
                },
              };
            },
            signal: (pid, signal) => {
              signals.push({ pid, signal });
            },
          }),
        ),
      ).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('returned child PID'),
      });

      const captured = fixture.latestChild();
      expect(captured.child.exitCode).toBe(124);
      expect(signals).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    }),
  15_000,
);

test.each<Readonly<{ label: string; mutate: IdentityMutation }>>([
  {
    label: 'PPID',
    mutate: (identity) => ({ ...identity, parentPid: identity.parentPid + 1 }),
  },
  {
    label: 'PGID',
    mutate: (identity) => ({ ...identity, processGroupId: identity.processGroupId + 1 }),
  },
  {
    label: 'SID',
    mutate: (identity) => ({ ...identity, sessionId: identity.sessionId + 1 }),
  },
])(
  'keeps a wrong initial $label topology closed until self-expiry without granting signal authority',
  async ({ mutate }) => {
    const fixtureGroupSignals: Array<
      Readonly<{ processGroupId: number; signal: NodeJS.Signals }>
    > = [];
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'not-launched');
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];

      await expect(
        spawnGatedProcess(
          {
            root,
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'bad')",
            ],
            env: { MARKER: marker },
          },
          fixtureDependencies(fixture, {
            lookupProcess: (pid) => {
              const actual = lookupProcess(pid);
              return actual.kind === 'present'
                ? { ...actual, identity: mutate(actual.identity) }
                : actual;
            },
            signal: (pid, signal) => {
              signals.push({ pid, signal });
            },
          }),
        ),
      ).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('expected detached anchor'),
      });

      const captured = fixture.latestChild();
      expect(captured.child.exitCode).toBe(124);
      expect(signals).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    }, {
      groupSignal: (processGroupId, signal) => {
        fixtureGroupSignals.push({ processGroupId, signal });
        process.kill(-processGroupId, signal);
      },
    });
    expect(fixtureGroupSignals).toEqual([]);
  },
  15_000,
);

test(
  'retains a visible cleanup failure when unknown authority outlives gate self-expiry',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'not-launched');
      const signals: Array<Readonly<{ pid: number; signal: NodeJS.Signals }>> = [];

      await expect(
        spawnGatedProcess(
          {
            root,
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'bad')",
            ],
            env: { MARKER: marker },
          },
          fixtureDependencies(fixture, {
            gateEnvironment: { CASN_LIFECYCLE_TEST_GATE_HANG_AFTER_EXPIRY_MS: '5000' },
            lookupProcess: () => ({ kind: 'unknown', reason: 'injected-unknown' }),
            signal: (pid, signal) => {
              signals.push({ pid, signal });
            },
            unreleasedExitTimeoutMs: 2_500,
          }),
        ),
      ).rejects.toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('retained cleanup failure'),
      });

      const captured = fixture.latestChild();
      expect(captured.child.exitCode).toBeNull();
      expect(captured.child.signalCode).toBeNull();
      expect(signals).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    }),
  15_000,
);

test(
  'preserves an exact nonzero target outcome through the stable anchor',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '-e',
            "process.stdout.write('literal stdout'); process.stderr.write('literal stderr'); process.exitCode=23",
          ],
          env: {},
        },
        fixtureDependencies(fixture),
      );

      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 5_000)).toEqual({ kind: 'exit', code: 23 });
      await finishGatedProcess(owned, 5_000);
      expect(readFileSync(owned.stdoutPath, 'utf8')).toBe('literal stdout');
      expect(readFileSync(owned.stderrPath, 'utf8')).toBe('literal stderr');
      expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
    }),
  15_000,
);

test(
  'ignores poisoned parent gate-test variables on the default spawn path',
  async () => {
    const poisonedEnvironment = {
      CASN_LIFECYCLE_TEST_GATE_MODE: '1',
      CASN_LIFECYCLE_TEST_GATE_WAITING_DELAY_MS: '5000',
      CASN_LIFECYCLE_TEST_GATE_HANG_AFTER_EXPIRY_MS: '5000',
    } as const;
    const previous = Object.fromEntries(
      Object.keys(poisonedEnvironment).map((name) => [name, process.env[name]]),
    );
    for (const [name, value] of Object.entries(poisonedEnvironment)) {
      process.env[name] = value;
    }

    try {
      await withOwnedFixture(async (fixture) => {
        const root = fixture.createRoot();
        const owned = await spawnGatedProcess(
          { root, command: process.execPath, args: ['-e', 'process.exitCode=19'], env: {} },
          fixtureDependencies(fixture),
        );

        await releaseGatedProcess(owned);
        expect(await waitForOwnedOutcome(owned, 5_000)).toEqual({ kind: 'exit', code: 19 });
        await finishGatedProcess(owned, 5_000);
        expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
      });
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  },
  15_000,
);

const invalidDeadlineValues = [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 2_147_483_648] as const;

test.each([
  [99, 'accepted'],
  [100, 'rejected'],
] as const)(
  'samples gate readiness at %ims against the strict 100ms monotonic deadline',
  async (observedAt, expected) => {
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      let clock = 0;
      const base = fixtureDependencies(fixture, {
        waitingTimeoutMs: 100,
        observeSpawn: (child) => {
          fixture.captureChild(child);
          child.on('message', (message: unknown) => {
            if (
              typeof message === 'object' &&
              message !== null &&
              'type' in message &&
              message.type === 'waiting'
            ) {
              clock = observedAt;
            }
          });
        },
      });
      const attempt = spawnGatedProcess(
        { root, command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
        withDeadlineActors(base, () => clock),
      );

      if (expected === 'rejected') {
        await expect(attempt).rejects.toMatchObject({
          exitCode: 124,
          message: 'gate waiting: timed out after 100ms',
        });
        return;
      }

      const owned = await attempt;
      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 1_000)).toEqual({ kind: 'exit', code: 0 });
      await finishGatedProcess(owned, 1_000);
      expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
    });
  },
  15_000,
);

test.each([
  [99, { kind: 'exit', code: 41 }],
  [100, { kind: 'timeout', phase: 'outcome' }],
] as const)(
  'samples the target outcome at %ims against the strict 100ms monotonic deadline',
  async (observedAt, expected) => {
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      let clock = 0;
      const base = fixtureDependencies(fixture, {
        observeSpawn: (child) => {
          fixture.captureChild(child);
          child.on('message', (message: unknown) => {
            if (
              typeof message === 'object' &&
              message !== null &&
              'type' in message &&
              message.type === 'outcome'
            ) {
              clock = observedAt;
            }
          });
        },
      });
      const owned = await spawnGatedProcess(
        { root, command: process.execPath, args: ['-e', 'process.exitCode=41'], env: {} },
        withDeadlineActors(base, () => clock),
      );
      await releaseGatedProcess(owned);

      expect(await waitForOwnedOutcome(owned, 100)).toEqual(expected);
      clock = 0;
      await finishGatedProcess(owned, 1_000);
      expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
    });
  },
  15_000,
);

test.each([
  [999, 'accepted'],
  [1_000, 'rejected'],
] as const)(
  'samples finish IPC settlement at %ims against the strict 1000ms monotonic deadline',
  async (observedAt, expected) => {
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      let clock = 0;
      const owned = await spawnGatedProcess(
        { root, command: process.execPath, args: ['-e', 'process.exitCode=43'], env: {} },
        withDeadlineActors(fixtureDependencies(fixture), () => clock),
      );
      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 1_000)).toEqual({ kind: 'exit', code: 43 });
      const restoreSend = interceptMessageSettlement(owned.child, 'finish', () => {
        clock = observedAt;
      });

      try {
        if (expected === 'rejected') {
          await expect(finishGatedProcess(owned, 2_000)).rejects.toMatchObject({
            exitCode: 124,
            message: 'finish: IPC send timed out',
          });
        } else {
          await finishGatedProcess(owned, 2_000);
          expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
        }
      } finally {
        restoreSend();
      }
    });
  },
  15_000,
);

test.each(invalidDeadlineValues)(
  'rejects invalid waiting deadline %s before creating logs or a gate child',
  async (waitingTimeoutMs) => {
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      await expect(
        spawnGatedProcess(
          { root, command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
          fixtureDependencies(fixture, { waitingTimeoutMs }),
        ),
      ).rejects.toThrow('waitingTimeoutMs must be an integer from 1 through 2147483647ms');
      expect(readdirSync(root.path)).toEqual([]);
    });
  },
  15_000,
);

test.each(invalidDeadlineValues)(
  'rejects invalid unreleased-exit deadline %s before creating logs or a gate child',
  async (unreleasedExitTimeoutMs) => {
    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      await expect(
        spawnGatedProcess(
          { root, command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
          fixtureDependencies(fixture, { unreleasedExitTimeoutMs }),
        ),
      ).rejects.toThrow('unreleasedExitTimeoutMs must be an integer from 1 through 2147483647ms');
      expect(readdirSync(root.path)).toEqual([]);
    });
  },
  15_000,
);

test(
  'rejects invalid public outcome deadlines before returning an available outcome',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const owned = await spawnGatedProcess(
        { root, command: process.execPath, args: ['-e', 'process.exitCode=17'], env: {} },
        fixtureDependencies(fixture),
      );
      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 5_000)).toEqual({ kind: 'exit', code: 17 });

      for (const timeoutMs of invalidDeadlineValues) {
        await expect(waitForOwnedOutcome(owned, timeoutMs)).rejects.toThrow(
          'timeoutMs must be an integer from 1 through 2147483647ms',
        );
      }
      await finishGatedProcess(owned, 5_000);
      expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
    }),
  15_000,
);

test(
  'rejects invalid public finish deadlines without consuming finalization authority',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const owned = await spawnGatedProcess(
        { root, command: process.execPath, args: ['-e', 'process.exitCode=29'], env: {} },
        fixtureDependencies(fixture),
      );
      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 5_000)).toEqual({ kind: 'exit', code: 29 });

      for (const timeoutMs of invalidDeadlineValues) {
        await expect(finishGatedProcess(owned, timeoutMs)).rejects.toThrow(
          'timeoutMs must be an integer from 1 through 2147483647ms',
        );
      }
      await finishGatedProcess(owned, 5_000);
      expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
    }),
  15_000,
);

test(
  'accepts the inclusive maximum deadline at dependency and public boundaries',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const owned = await spawnGatedProcess(
        { root, command: process.execPath, args: ['-e', 'process.exitCode=31'], env: {} },
        fixtureDependencies(fixture, {
          waitingTimeoutMs: 2_147_483_647,
          unreleasedExitTimeoutMs: 2_147_483_647,
        }),
      );
      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 2_147_483_647)).toEqual({ kind: 'exit', code: 31 });
      await finishGatedProcess(owned, 2_147_483_647);
      expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
    }),
  15_000,
);

test(
  'caps both logs at one MiB, drains overflow, and returns finalization failure',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '-e',
            "const chunk=Buffer.alloc(1024*1024+257,120); process.stdout.write(chunk,()=>process.stderr.write(chunk))",
          ],
          env: {},
        },
        fixtureDependencies(fixture),
      );

      await releaseGatedProcess(owned);
      expect(await waitForOwnedOutcome(owned, 5_000)).toEqual({ kind: 'exit', code: 0 });
      let finalizationFailure: unknown;
      try {
        await finishGatedProcess(owned, 5_000);
      } catch (error: unknown) {
        finalizationFailure = error;
      }
      expect(finalizationFailure).toMatchObject({
        exitCode: 70,
        message: expect.stringContaining('stdout exceeded 1048576 byte capture limit'),
      });
      expect(finalizationFailure).toMatchObject({
        message: expect.stringContaining('stderr exceeded 1048576 byte capture limit'),
      });
      expect(statSync(owned.stdoutPath).size).toBe(1024 * 1024);
      expect(statSync(owned.stderrPath).size).toBe(1024 * 1024);
      expect(statSync(owned.stdoutPath).mode & 0o777).toBe(0o600);
      expect(statSync(owned.stderrPath).mode & 0o777).toBe(0o600);
      expect(removeOwnedRoot(root)).toEqual({ kind: 'removed' });
    }),
  15_000,
);
