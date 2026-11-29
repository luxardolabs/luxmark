// Locks the Dockerfile's OS package layer to a daily rebuild (repo.os_packages_refreshed).
//
// `RUN apk upgrade` is cached by its text, so without a build arg that changes daily the layer is served
// as first built and the image keeps shipping packages with fixed CVEs. The image block passes
// `--build-arg OS_UPGRADE_DATE=<today, UTC>` on every build; declaring the ARG right above the RUN makes
// the date part of that layer's cache key.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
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

// The Dockerfile is held to exact text, comments included: tests/golden/image-build.golden.txt is a verbatim copy.
// Comments stay in because a leading `# syntax=`, `# escape=` or `# check=` line is a parser directive
// that changes how the image builds. Changing the Dockerfile on purpose means copying it over its
// golden in the same commit.

test('the Dockerfile matches its reviewed golden, byte for byte', () => {
  const golden = readFileSync(join(root, 'tests/golden/image-build.golden.txt'), 'utf8');
  assert.equal(dockerfile, golden, 'Dockerfile changed: review it, then copy it to tests/golden/image-build.golden.txt');
  assert.notEqual(`# syntax=docker/dockerfile:1\n${dockerfile}`, golden, 'a parser directive passes');
});

// The two hand-written local build targets are held to what make will run: the output of
// `make -n <target>`, prerequisites included, every variable expanded, and make's warnings (a second
// recipe for the target says "overriding recipe"), must equal tests/golden/make-n-<target>.txt. Only
// the values that change from run to run are replaced, as literal text: the repo path, today's date, the
// build timestamp, the VERSION file and the commit. Any edit to what the build does (a step appended or
// inserted, another recipe, a prerequisite, a changed variable) changes the output and fails here until
// the golden is regenerated in the same commit, after review:
//   docker run --rm -e UPDATE_GOLDEN=1 -v "<checkout>":/w -w /w node:24 node --test tests/dockerfile.test.js

const GOLDEN_HOME = '/nonexistent/golden-home';

function makeDryRun(target, extra) {
  const args = ['-n', '--no-print-directory', ...(extra ? [`--eval=${extra}`] : []), target];
  const env = { PATH: process.env.PATH, HOME: GOLDEN_HOME };
  const before = today();
  const run = spawnSync('make', args, { cwd: root, env, encoding: 'utf8' });
  const after = today();
  return { output: `${run.stdout ?? ''}${run.stderr ?? ''}exit ${run.status}\n`, days: [before, after] };
}

function normalised({ output, days }) {
  const git = spawnSync('git', ['-c', `safe.directory=${root}`, 'rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const commit = git.status === 0 ? git.stdout.trim() : 'unknown';
  const version = readFileSync(join(root, 'VERSION'), 'utf8').trim();
  let text = output.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g, '{{TIMESTAMP}}');
  for (const day of days) text = text.split(day).join('{{TODAY}}');
  return text
    .split(root).join('{{ROOT}}')
    .split(`BUILD_COMMIT="${commit}"`).join('BUILD_COMMIT="{{COMMIT}}"')
    .split(version).join('{{VERSION}}');
}

for (const target of ['build-local', 'docker-build-local']) {
  test(`make -n ${target} runs exactly its reviewed golden`, () => {
    const file = join(root, 'tests/golden', `make-n-${target}.txt`);
    const actual = normalised(makeDryRun(target));
    if (process.env.UPDATE_GOLDEN === '1') writeFileSync(file, actual);
    assert.equal(actual, readFileSync(file, 'utf8'), `make -n ${target} changed: review it, then regenerate tests/golden/make-n-${target}.txt`);
    const changed = {
      'a step appended to the recipe': `${target}: ; @docker push ghcr.io/luxardolabs/luxmark:latest`,
      'a prerequisite added': `${target}: local-prep\nlocal-prep: ; docker buildx use default`,
      // --eval is read before the Makefile, so `override` stands in for a later committed assignment.
      'a variable the recipe uses': 'override PLATFORM_DEV := linux/arm64\noverride PROJECT_NAME := other',
    };
    for (const [what, line] of Object.entries(changed)) {
      assert.notEqual(normalised(makeDryRun(target, line)), actual, `${what} passes the golden`);
    }
  });
}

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

