// Locks the Dockerfile's OS package layer to a daily rebuild (repo.os_packages_refreshed).
//
// `RUN apk upgrade` is cached by its text, so without a build arg that changes daily the layer is served
// as first built and the image keeps shipping packages with fixed CVEs. The image block passes
// `--build-arg OS_UPGRADE_DATE=<today, UTC>` on every build; declaring the ARG right above the RUN makes
// the date part of that layer's cache key.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

// Exact text, nothing parsed (as in compose.test.js): tests/golden/Dockerfile.live holds every line of
// the Dockerfile that is not blank or a whole-line comment, and tests/golden/makefile-local-builds.mk
// holds the two hand-written local build targets verbatim, each passing OS_UPGRADE_DATE. The image
// block's builds are emitted and judged by repo.emitted_assets_current. Changing either on purpose
// means changing its golden in the same commit.

const live = (text) => text.split('\n').filter((l) => !/^\s*(#.*)?$/.test(l)).join('\n');
const golden = (name) => readFileSync(join(root, 'tests/golden', name), 'utf8');

test('the Dockerfile matches its reviewed golden, line for line', () => {
  assert.equal(live(dockerfile), golden('Dockerfile.live').replace(/\n$/, ''), 'Dockerfile changed: review it, then update tests/golden/Dockerfile.live');
});

test('the hand-written local builds match their reviewed golden and are each defined once', () => {
  const builds = golden('makefile-local-builds.mk');
  assert.match(builds, /--build-arg OS_UPGRADE_DATE=\$\(OS_UPGRADE_DATE\)/);
  assert.ok(makefile.includes(builds), 'docker-build-local or build-local changed: review it, then update tests/golden/makefile-local-builds.mk');
  for (const target of ['docker-build-local', 'build-local']) {
    assert.equal(makefile.split('\n').filter((l) => l.startsWith(`${target}:`)).length, 1, `${target} is defined more than once`);
  }
  assert.match(makefile, /^OS_UPGRADE_DATE \?= \$\(shell date -u \+%Y-%m-%d\)$/m);
  const dropped = makefile.replace('\t\t--build-arg OS_UPGRADE_DATE=$(OS_UPGRADE_DATE) \\\n', '');
  assert.notEqual(dropped, makefile);
  assert.equal(dropped.includes(builds), false, 'a local build without the arg passes');
});

