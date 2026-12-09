/** @jest-environment node */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createFinalizeOwnedRunForTests,
  finalizeOwnedRun,
  resolveExitStatus,
} from '@/scripts/ci/disposable-lifecycle/finalize';
import { lookupGroup, lookupProcess } from '@/scripts/ci/disposable-lifecycle/proc';
import {
  assertOwnedProcessAuthority,
  releaseGatedProcess,
  spawnGatedProcess,
  waitForOwnedOutcome,
  type OwnedProcess,
} from '@/scripts/ci/disposable-lifecycle/owned-process';
import type { ProcessIdentity } from '@/scripts/ci/disposable-lifecycle/types';

import {
  fixtureInventory,
  sameIdentity,
  waitForFixtureFile,
  captureOwnedGroupMembers,
  waitForFixtureProcessState,
  expectStableOwnedAbsence,
  OwnedFixture,
  fixtureDependencies,
  finalizeTestActors,
  withOwnedFixture,
} from './disposable-lifecycle-fixture';

test(
  'interrupts a fixture at its outer deadline and removes every owned path',
  async () => {
    const before = fixtureInventory();
    let rootPath: string | undefined;
    let directoryPath: string | undefined;

    await expect(
      withOwnedFixture(
        async (fixture, interruption) => {
          rootPath = fixture.createRoot().path;
          directoryPath = fixture.createDirectory();
          await new Promise<never>((_resolve, reject) => {
            interruption.addEventListener(
              'abort',
              () => reject(new Error('fixture run observed deadline abort')),
              { once: true },
            );
          });
        },
        { timeoutMs: 100 },
      ),
    ).rejects.toThrow('fixture deadline exceeded after 100ms');

    expect(rootPath).toBeDefined();
    expect(directoryPath).toBeDefined();
    expect(existsSync(rootPath ?? '')).toBe(false);
    expect(existsSync(directoryPath ?? '')).toBe(false);
    expect(fixtureInventory()).toEqual(before);
  },
  15_000,
);

test(
  'interrupts a fixture on SIGTERM and removes every owned path',
  async () => {
    const before = fixtureInventory();
    const signalSource = new EventEmitter();
    let rootPath: string | undefined;
    let directoryPath: string | undefined;

    const run = withOwnedFixture(
      async (fixture, interruption) => {
        rootPath = fixture.createRoot().path;
        directoryPath = fixture.createDirectory();
        await new Promise<never>((_resolve, reject) => {
          interruption.addEventListener(
            'abort',
            () => reject(new Error('fixture run observed signal abort')),
            { once: true },
          );
        });
      },
      { signalSource, timeoutMs: 2_000 },
    );
    while (directoryPath === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    signalSource.emit('SIGTERM');

    await expect(run).rejects.toThrow('fixture interrupted by SIGTERM');
    expect(rootPath).toBeDefined();
    expect(existsSync(rootPath ?? '')).toBe(false);
    expect(existsSync(directoryPath)).toBe(false);
    expect(fixtureInventory()).toEqual(before);
  },
  15_000,
);

test(
  'cleans every owned path when the fixture body assertion fails',
  async () => {
    const before = fixtureInventory();
    let rootPath: string | undefined;
    let directoryPath: string | undefined;

    await expect(
      withOwnedFixture(async (fixture) => {
        rootPath = fixture.createRoot().path;
        directoryPath = fixture.createDirectory();
        expect('actual').toBe('intentional-mismatch');
      }),
    ).rejects.toThrow('intentional-mismatch');

    expect(rootPath).toBeDefined();
    expect(directoryPath).toBeDefined();
    expect(existsSync(rootPath ?? '')).toBe(false);
    expect(existsSync(directoryPath ?? '')).toBe(false);
    expect(fixtureInventory()).toEqual(before);
  },
  15_000,
);

test(
  'attempts later cleanup ledgers after the first cleanup failure',
  async () => {
    const before = fixtureInventory();
    const fixture = new OwnedFixture();
    const laterDirectory = fixture.createDirectory();
    const failingDirectory = fixture.createDirectory();
    const failingStat = lstatSync(failingDirectory, { bigint: true });
    const unauthorizedPath = join(failingDirectory, 'unauthorized');
    writeFileSync(unauthorizedPath, 'owned by this test');

    try {
      await expect(fixture.cleanup()).rejects.toBeInstanceOf(AggregateError);
      expect(existsSync(laterDirectory)).toBe(false);
      expect(existsSync(failingDirectory)).toBe(true);
    } finally {
      if (existsSync(unauthorizedPath)) {
        const current = lstatSync(failingDirectory, { bigint: true });
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          current.dev !== failingStat.dev ||
          current.ino !== failingStat.ino
        ) {
          throw new Error('test rescue directory identity changed');
        }
        const unauthorized = lstatSync(unauthorizedPath);
        if (!unauthorized.isFile() || unauthorized.isSymbolicLink()) {
          throw new Error('test rescue entry identity changed');
        }
        unlinkSync(unauthorizedPath);
      }
      await fixture.cleanup();
    }

    expect(fixtureInventory()).toEqual(before);
  },
  15_000,
);

test(
  'bounds an observeSpawn exception with unopened-gate self-expiry and no fixture group signal',
  async () => {
    const before = fixtureInventory();
    const fixtureGroupSignals: Array<
      Readonly<{ processGroupId: number; signal: NodeJS.Signals }>
    > = [];

    await expect(
      withOwnedFixture(
        async (fixture) => {
          const root = fixture.createRoot();
          let capturedChild: ChildProcess | undefined;
          await expect(
            spawnGatedProcess(
              { root, command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
              fixtureDependencies(fixture, {
                observeSpawn: (child) => {
                  capturedChild = child;
                  fixture.captureChild(child);
                  throw new Error('injected observeSpawn failure');
                },
              }),
            ),
          ).rejects.toMatchObject({
            exitCode: 71,
            message: expect.stringContaining('self-expired and was reaped'),
          });
          expect(capturedChild).toBeDefined();
          expect(capturedChild?.exitCode).toBe(124);
        },
        {
          groupSignal: (processGroupId, signal) => {
            fixtureGroupSignals.push({ processGroupId, signal });
            process.kill(-processGroupId, signal);
          },
        },
      ),
    ).resolves.toBeUndefined();

    expect(fixtureGroupSignals).toEqual([]);
    expect(fixtureInventory()).toEqual(before);
  },
  15_000,
);

test(
  'finalizes a cooperative target with group TERM and stable exact absence',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'cooperative-ready');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; process.on('SIGTERM', () => process.exit(0)); writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );

      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      const members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      await expect(finalizeOwnedRun(owned, 1_000)).resolves.toEqual({ kind: 'clean' });
      expect(existsSync(root.path)).toBe(false);
      await expectStableOwnedAbsence(owned.anchor, members);
    }, { timeoutMs: 15_000 }),
  15_000,
);

test(
  'escalates an ignored group TERM to bounded group KILL and stable exact absence',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'ignored-term-ready');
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
        fixtureDependencies(fixture),
      );

      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      const members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      await expect(finalizeOwnedRun(owned, 250)).resolves.toEqual({ kind: 'clean' });
      expect(existsSync(root.path)).toBe(false);
      await expectStableOwnedAbsence(owned.anchor, members);
    }, { timeoutMs: 15_000 }),
  15_000,
);

test(
  'retains overflow diagnostics and the owned root after escalated reap failure',
  async () => {
    let rootPath: string | undefined;

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      rootPath = root.path;
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'overflow-escalation-ready');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; const chunk=Buffer.alloc(1024*1024+257,120); process.on('SIGTERM', () => undefined); process.stdout.write(chunk, () => writeFileSync(process.env.MARKER, 'ready')); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );

      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      const members = await captureOwnedGroupMembers(owned.anchor, 2_000);

      await expect(finalizeOwnedRun(owned, 250)).resolves.toEqual({
        kind: 'failed',
        code: 70,
        diagnostics: ['stdout exceeded 1048576 byte capture limit'],
      });
      expect(existsSync(root.path)).toBe(true);
      expect(statSync(owned.stdoutPath).size).toBe(1024 * 1024);
      await expectStableOwnedAbsence(owned.anchor, members);
    }, { timeoutMs: 15_000 });

    if (rootPath === undefined) {
      throw new Error('overflow escalation root path was not captured');
    }
    expect(existsSync(rootPath)).toBe(false);
  },
  15_000,
);

test(
  'kills a stopped target through the freshly authorized group and reaps it',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'stopped-ready');
      const signals: NodeJS.Signals[] = [];
      let ownershipAssertions = 0;
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'ready'); process.kill(process.pid, 'SIGSTOP'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );

      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      const members = await captureOwnedGroupMembers(owned.anchor, 2_000);
      expect(members).toHaveLength(1);
      const member = members[0];
      if (member === undefined) {
        throw new Error('fixture stopped target identity was not captured');
      }
      await waitForFixtureProcessState(member, 'T', 2_000);

      const testFinalize = createFinalizeOwnedRunForTests(
        finalizeTestActors({
          assertOwnedProcess: (candidate) => {
            ownershipAssertions += 1;
            assertOwnedProcessAuthority(candidate);
          },
          signalGroup: (processGroupId, signal) => {
            signals.push(signal);
            process.kill(-processGroupId, signal);
          },
        }),
      );
      await expect(
        testFinalize(owned, 250),
      ).resolves.toEqual({ kind: 'clean' });
      expect(ownershipAssertions).toBe(2);
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(existsSync(root.path)).toBe(false);
      await expectStableOwnedAbsence(owned.anchor, members);
    }, { timeoutMs: 15_000 }),
  15_000,
);

test(
  'finalizes a surviving same-group descendant after its target leader exits',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'descendant-ready');
      const signals: NodeJS.Signals[] = [];
      const descendantSource =
        "process.on('SIGTERM', () => process.exit(0)); setInterval(() => undefined, 1000)";
      const targetSource = [
        "import { spawn } from 'node:child_process'",
        "import { writeFileSync } from 'node:fs'",
        `const descendant = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(descendantSource)}], { stdio: 'inherit' })`,
        "writeFileSync(process.env.MARKER, String(descendant.pid))",
        'descendant.unref()',
        'process.exit(23)',
      ].join('; ');
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: ['--input-type=module', '-e', targetSource],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );

      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      const child = await waitForOwnedOutcome(owned, 2_000);
      expect(child).toEqual({ kind: 'exit', code: 23 });
      const members = await captureOwnedGroupMembers(owned.anchor, 2_000);
      expect(members).toHaveLength(1);

      const testFinalize = createFinalizeOwnedRunForTests(
        finalizeTestActors({
          signalGroup: (processGroupId, signal) => {
            signals.push(signal);
            process.kill(-processGroupId, signal);
          },
        }),
      );
      const cleanup = await testFinalize(owned, 1_000);
      expect(cleanup).toEqual({ kind: 'clean' });
      expect(resolveExitStatus(child, cleanup)).toBe(23);
      expect(signals).toEqual(['SIGTERM']);
      expect(existsSync(root.path)).toBe(false);
      await expectStableOwnedAbsence(owned.anchor, members);
    }, { timeoutMs: 15_000 }),
  15_000,
);

test(
  'fails closed on an unknown anchor lookup before sending any group signal',
  async () => {
    let anchor: ProcessIdentity | undefined;
    let members: readonly ProcessIdentity[] = [];
    const signals: NodeJS.Signals[] = [];

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'unknown-ready');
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

      const testFinalize = createFinalizeOwnedRunForTests(
        finalizeTestActors({
          lookupProcess: () => ({ kind: 'unknown', reason: 'injected-unknown' }),
          signalGroup: (_processGroupId, signal) => {
            signals.push(signal);
          },
        }),
      );
      await expect(testFinalize(owned, 250)).resolves.toEqual({
        kind: 'failed',
        code: 70,
        diagnostics: ['TERM: anchor lookup unknown:injected-unknown'],
      });
      expect(signals).toEqual([]);
      expect(existsSync(root.path)).toBe(true);
      expect(lookupProcess(owned.anchor.pid).kind).toBe('present');
    }, { timeoutMs: 15_000 });

    if (anchor === undefined) {
      throw new Error('fixture unknown-lookup anchor identity was not captured');
    }
    await expectStableOwnedAbsence(anchor, members);
  },
  15_000,
);

test(
  'fails cleanup when a registered member appears during the stabilization window',
  () =>
    withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const marker = fixture.absentFile(markerDirectory, 'stabilization-ready');
      const signals: NodeJS.Signals[] = [];
      const owned = await spawnGatedProcess(
        {
          root,
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; process.on('SIGTERM', () => process.exit(0)); writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
          ],
          env: { MARKER: marker },
        },
        fixtureDependencies(fixture),
      );

      await releaseGatedProcess(owned);
      await waitForFixtureFile(marker, 2_000);
      const members = await captureOwnedGroupMembers(owned.anchor, 2_000);
      const registered = members[0];
      if (registered === undefined) {
        throw new Error('fixture stabilization member identity was not captured');
      }
      let fullGroupObservations = 0;

      const testFinalize = createFinalizeOwnedRunForTests(
        finalizeTestActors({
          lookupGroup: (processGroupId, sessionId, excludedPids) => {
            if (excludedPids.size === 0) {
              fullGroupObservations += 1;
              if (fullGroupObservations === 3) {
                return { kind: 'present', members: [registered] };
              }
            }
            return lookupGroup(processGroupId, sessionId, undefined, excludedPids);
          },
          signalGroup: (processGroupId, signal) => {
            signals.push(signal);
            process.kill(-processGroupId, signal);
          },
        }),
      );
      await expect(testFinalize(owned, 1_000)).resolves.toEqual({
        kind: 'failed',
        code: 70,
        diagnostics: ['stabilization: owned group remained present'],
      });
      expect(fullGroupObservations).toBe(3);
      expect(signals).toEqual(['SIGTERM']);
      expect(existsSync(root.path)).toBe(false);
      await expectStableOwnedAbsence(owned.anchor, members);
    }, { timeoutMs: 15_000 }),
  15_000,
);

test(
  'leaves an unregistered fixture process alive until its separate owner cleans it',
  async () => {
    let unregisteredIdentity: ProcessIdentity | undefined;

    await withOwnedFixture(async (separateOwner) => {
      const unregisteredMarkerDirectory = separateOwner.createDirectory();
      const unregisteredMarker = separateOwner.absentFile(
        unregisteredMarkerDirectory,
        'unregistered-ready',
      );
      const unregistered = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
        ],
        { detached: true, env: { ...process.env, MARKER: unregisteredMarker }, stdio: 'ignore' },
      );
      separateOwner.captureChild(unregistered);
      await waitForFixtureFile(unregisteredMarker, 2_000);
      const unregisteredAnchor = separateOwner.latestChild().identity;
      unregisteredIdentity = unregisteredAnchor;

      await withOwnedFixture(async (fixture) => {
        const root = fixture.createRoot();
        const markerDirectory = fixture.createDirectory();
        const marker = fixture.absentFile(markerDirectory, 'registered-ready');
        const owned = await spawnGatedProcess(
          {
            root,
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              "import { writeFileSync } from 'node:fs'; process.on('SIGTERM', () => process.exit(0)); writeFileSync(process.env.MARKER, 'ready'); setInterval(() => undefined, 1000)",
            ],
            env: { MARKER: marker },
          },
          fixtureDependencies(fixture),
        );

        await releaseGatedProcess(owned);
        await waitForFixtureFile(marker, 2_000);
        const members = await captureOwnedGroupMembers(owned.anchor, 2_000);
        await expect(finalizeOwnedRun(owned, 1_000)).resolves.toEqual({ kind: 'clean' });
        await expectStableOwnedAbsence(owned.anchor, members);

        const unregisteredLookup = lookupProcess(unregisteredAnchor.pid);
        expect(unregisteredLookup.kind).toBe('present');
        if (unregisteredLookup.kind === 'present') {
          expect(sameIdentity(unregisteredLookup.identity, unregisteredAnchor)).toBe(true);
        }
      }, { timeoutMs: 15_000 });

      expect(lookupProcess(unregisteredAnchor.pid).kind).toBe('present');
    }, { timeoutMs: 15_000 });

    if (unregisteredIdentity === undefined) {
      throw new Error('separate fixture identity was not captured');
    }
    await expectStableOwnedAbsence(unregisteredIdentity, []);
  },
  15_000,
);

test(
  'rejects a structural OwnedProcess copy before any production group signal',
  async () => {
    let anchor: ProcessIdentity | undefined;
    let members: readonly ProcessIdentity[] = [];

    await withOwnedFixture(async (fixture) => {
      const root = fixture.createRoot();
      const markerDirectory = fixture.createDirectory();
      const ready = fixture.absentFile(markerDirectory, 'forged-ready');
      const term = fixture.absentFile(markerDirectory, 'forged-term');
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
      const forged: OwnedProcess = Object.freeze({ ...owned });

      await expect(finalizeOwnedRun(forged, 250)).resolves.toEqual({
        kind: 'failed',
        code: 70,
        diagnostics: ['unrecognized owned process'],
      });
      expect(existsSync(term)).toBe(false);
      expect(existsSync(root.path)).toBe(true);
      const lookup = lookupProcess(owned.anchor.pid);
      expect(lookup.kind).toBe('present');
      if (lookup.kind === 'present') {
        expect(sameIdentity(lookup.identity, owned.anchor)).toBe(true);
      }
    }, { timeoutMs: 15_000 });

    if (anchor === undefined) {
      throw new Error('forged OwnedProcess anchor was not captured');
    }
    await expectStableOwnedAbsence(anchor, members);
  },
  15_000,
);
