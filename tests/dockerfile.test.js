// Locks the Dockerfile's OS package layer to a daily rebuild (repo.os_packages_refreshed).
//
// `RUN apk upgrade` is cached by its text, so without a build arg that changes daily the layer is served
// as first built and the image keeps shipping packages with fixed CVEs. The image block passes
// `--build-arg OS_UPGRADE_DATE=<today, UTC>` on every build; declaring the ARG right above the RUN makes
// the date part of that layer's cache key.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
const makefile = readFileSync(join(root, 'Makefile'), 'utf8');

test('ARG OS_UPGRADE_DATE sits directly above the apk upgrade RUN', () => {
  const lines = dockerfile.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
  const i = lines.findIndex((l) => /^RUN\s+apk\s+upgrade\b/.test(l));
  assert.ok(i > 0, 'Dockerfile has no `RUN apk upgrade`');
  assert.equal(lines[i - 1].trim(), 'ARG OS_UPGRADE_DATE');
});

// The Dockerfile is held to exact text, comments included: tests/golden/Dockerfile is a verbatim copy.
// Comments stay in because a leading `# syntax=`, `# escape=` or `# check=` line is a parser directive
// that changes how the image builds. Changing the Dockerfile on purpose means copying it over its
// golden in the same commit.

test('the Dockerfile matches its reviewed golden, byte for byte', () => {
  const golden = readFileSync(join(root, 'tests/golden/Dockerfile'), 'utf8');
  assert.equal(dockerfile, golden, 'Dockerfile changed: review it, then copy it to tests/golden/Dockerfile');
  assert.notEqual(`# syntax=docker/dockerfile:1\n${dockerfile}`, golden, 'a parser directive passes');
});

// The two hand-written local build targets are held to exact text: tests/golden/makefile-local-builds.mk
// is their recipes verbatim, and each target heads exactly one rule line, so no edit to what they run
// (an argument renamed, dropped, commented out, a second build, another Dockerfile) passes unreviewed.
// Changing them on purpose means regenerating that golden in the same commit:
//   awk '/^\.PHONY: docker-build-local$/,/^\t@echo .*Build complete!/' Makefile > tests/golden/makefile-local-builds.mk

test('the hand-written local build targets match their reviewed golden, verbatim', () => {
  const builds = readFileSync(join(root, 'tests/golden/makefile-local-builds.mk'), 'utf8');
  assert.ok(makefile.includes(builds), 'docker-build-local or build-local changed: review it, then regenerate tests/golden/makefile-local-builds.mk');
  for (const target of ['docker-build-local', 'build-local']) {
    assert.equal(makefile.split('\n').filter((l) => l.startsWith(`${target}:`)).length, 1, `${target} heads more than one rule line`);
  }
  const renamed = makefile.replace('--build-arg OS_UPGRADE_DATE=$(OS_UPGRADE_DATE)', '--build-arg APK_OS_UPGRADE_DATE=$(OS_UPGRADE_DATE)');
  assert.notEqual(renamed, makefile);
  assert.equal(renamed.includes(builds), false, 'a renamed build arg passes');
});

// The value the recipes pass is judged by what make resolves: `make -n <target>` must pass today's
// UTC date (the emitted `OS_UPGRADE_DATE ?=` default), exactly once. However a makefile sets the
// variable (`:=` anywhere, `override`, a target-specific or pattern rule), a frozen date shows here.

const today = () => new Date().toISOString().slice(0, 10);

// `make -n <target>` in the repo, with a clean environment. `extra` is a makefile line applied with
// --eval, which make reads as makefile text: the mutants below set the variable the ways a committed
// makefile line could.
// Every value the dry run gives OS_UPGRADE_DATE, however the argument is spelled (`--build-arg K=V`,
// `--build-arg=K=V`, quoted): docker takes the last of repeated build args, so the check requires
// exactly one.
const datesIn = (output) => [...output.matchAll(/OS_UPGRADE_DATE=([^\s"'\\]*)/g)].map((m) => m[1]);

function dryRunDates(target, extra) {
  const args = ['-n', '--no-print-directory', ...(extra ? [`--eval=${extra}`] : []), target];
  const run = spawnSync('make', args, { cwd: root, env: { PATH: process.env.PATH, HOME: tmpdir() }, encoding: 'utf8' });
  return datesIn(run.stdout ?? '');
}

test('every spelling of a build arg for OS_UPGRADE_DATE is counted', () => {
  const ok = '\t--build-arg OS_UPGRADE_DATE=2026-11-28 \\\n';
  assert.deepEqual(datesIn(ok), ['2026-11-28']);
  assert.deepEqual(datesIn(`${ok}\t--build-arg=OS_UPGRADE_DATE=2026-01-01 \\\n`), ['2026-11-28', '2026-01-01']);
  assert.deepEqual(datesIn(`${ok}\t--build-arg "OS_UPGRADE_DATE=2026-01-01" \\\n`), ['2026-11-28', '2026-01-01']);
  assert.deepEqual(datesIn(`${ok}\t--build-arg 'OS_UPGRADE_DATE=2026-01-01' \\\n`), ['2026-11-28', '2026-01-01']);
  assert.deepEqual(datesIn('\t--build-arg "OS_UPGRADE_DATE=2026-11-28" \\\n'), ['2026-11-28']);
});

for (const target of ['build-local', 'docker-build-local']) {
  test(`make ${target} passes today's date as OS_UPGRADE_DATE`, () => {
    const before = today();
    const dates = dryRunDates(target);
    const after = today();
    assert.equal(dates.length, 1, `make -n ${target} ran no build passing OS_UPGRADE_DATE`);
    assert.ok([before, after].includes(dates[0]), `make -n ${target} passes OS_UPGRADE_DATE=${dates[0]}`);
    const frozen = {
      'a := anywhere': 'OS_UPGRADE_DATE := 2026-01-01',
      'a target-specific value on a shared rule': 'docker-build-local build-local: OS_UPGRADE_DATE := 2026-01-01',
      'a pattern-specific value': '%-local: OS_UPGRADE_DATE = 2026-01-01',
    };
    for (const [how, line] of Object.entries(frozen)) {
      assert.deepEqual(dryRunDates(target, line), ['2026-01-01'], `${how}: the dry run did not see the frozen date`);
    }
  });
}

