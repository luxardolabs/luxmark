// Locks `make release` and `make release-public`: the emitted image block as this Makefile wires it.
// PLATFORMS is amd64 + arm64; candidates and the released :VERSION live in the private REGISTRY, and
// release-public copies a rescanned :VERSION to PUBLIC_REGISTRY (GHCR) together with :latest, then
// publishes the GitHub Release, so the Release never names a version users cannot pull.
//
// A release tag is immutable: prod pins it. So :$(VERSION) may only be pointed at the DIGEST of a
// candidate this run built from a provably clean, tagged tree, pushed to the private registry, and
// scanned on every platform, and never over a version already released. Each case runs the real
// recipe through make against a fake `docker` (and `gh`) that logs its argv, in a throwaway git repo
// holding this Makefile, and asserts what reached a registry.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = readFileSync(join(root, 'VERSION'), 'utf8').trim();
const HEX = 'ab'.repeat(32);
const PRIVATE = 'reg.test/luxardolabs/luxmark';
const GHCR = 'ghcr.io/luxardolabs/luxmark';
// `make release` runs `make check` first. In the sandbox its legs are the two guards the fake docker can
// answer for; the secret scan needs a real gitleaks reading a real history.
const GATE_LEGS = 'CHECK_LEGS := lint arch\n';

// MANIFEST: notfound | exists | unreachable   SCAN: pass | fail   DIGEST_OUT: what the digest read returns
// MANIFEST_EXISTS: a ref prefix that exists whatever MANIFEST says (the private :VERSION for release-public)
// DIGEST_GHCR: what the digest read returns for a ghcr.io ref (default: DIGEST_OUT's answer)
// DIGEST_LATEST: the same for ghcr.io :latest (default: DIGEST_GHCR's answer)
// REVISION: the commit the published images were built from (default: HEAD)
// ATTESTED: `attestation` makes the released index list a build attestation
// IMAGE_NAMES: text the released image's config holds
// PLATS: amd64only makes the candidate's arm64 image unpullable
const FAKE_DOCKER = `#!/bin/sh
echo "docker $*" >> "$DOCKER_LOG"
case "$1 $2" in
  "manifest inspect")
    [ -n "$MANIFEST_EXISTS" ] && case "$3" in "$MANIFEST_EXISTS"*) echo '{"schemaVersion":2}'; exit 0 ;; esac
    case "$MANIFEST" in
      exists) echo '{"schemaVersion":2}'; exit 0 ;;
      unreachable) echo 'Get "https://reg/v2/": dial tcp: lookup reg: no such host' >&2; exit 1 ;;
      *) echo 'no such manifest: reg/x:1' >&2; exit 1 ;;
    esac ;;
  "buildx imagetools")
    case "$*" in
      *inspect*ghcr.io*:latest*Manifest.Digest.Encoded*) echo "\${DIGEST_LATEST:-\${DIGEST_GHCR:-\${DIGEST_OUT:-${HEX}}}}" ;;
      *inspect*ghcr.io*Manifest.Digest.Encoded*) echo "\${DIGEST_GHCR:-\${DIGEST_OUT:-${HEX}}}" ;;
      *inspect*Manifest.Digest.Encoded*) echo "\${DIGEST_OUT:-${HEX}}" ;;
      *inspect*Manifest.MediaType*attestation*) echo "$ATTESTED" ;;
      *inspect*Manifest.MediaType*image.revision*) r=\${REVISION:-$(git rev-parse HEAD)}; echo "+ + $r $r " ;;
      *inspect*Manifest.MediaType*) echo 'application/vnd.oci.image.index.v1+json' ;;
      *inspect*Platform.OS*) echo 'linux/amd64 linux/arm64 ' ;;
      *inspect*image.revision*) r=\${REVISION:-$(git rev-parse HEAD)}; echo "$r $r " ;;
    esac; exit 0 ;;
  "buildx ls") exit 0 ;;
esac
if [ "$1" = pull ]; then case "$*" in *linux/arm64*) [ "$PLATS" = amd64only ] && { echo 'no matching manifest for linux/arm64' >&2; exit 1; } ;; esac; fi
if [ "$1" = save ]; then while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done
  t=$(mktemp -d); echo '[{"Config":"config.json"}]' > "$t/manifest.json"; printf '{"config":{"Env":["FROM_URL=%s"]}}' "$IMAGE_NAMES" > "$t/config.json"
  tar -cf "$out" -C "$t" manifest.json config.json; rm -r "$t"; exit 0; fi
if [ "$1" = run ]; then case "$*" in *--image-archive*) [ "$SCAN" = fail ] && exit 1 ;; esac; fi
# compose resolves the stack from the env file it is given (else .env): one service, its image and tag.
if [ "$1" = compose ]; then
  f=.env; prev=; for a in "$@"; do [ "$prev" = --env-file ] && f=$a; prev=$a; done
  img=$(sed -n 's/^LUXMARK_IMAGE=//p' "$f" 2>/dev/null); img=\${img:-ghcr.io/luxardolabs/luxmark}:$(sed -n 's/^TAG=//p' "$f" 2>/dev/null)
  case "$*" in
    *"config --images"*) echo "$img" ;;
    *" config"*) printf 'name: luxmark\\nservices:\\n  luxmark:\\n    image: %s\\n' "$img" ;;
  esac; exit 0
fi
# A guard's published :latest is the version this Makefile pins (GUARD_LATEST: another version).
if [ "$1" = run ]; then for g in luxarch luxlint luxaudit; do case "$*" in *"/$g:latest --version")
  v=$(sed -n "s/^$(echo "$g" | tr a-z A-Z)_VERSION *:= *//p" Makefile); echo "$g \${GUARD_LATEST:-$v}"; exit 0 ;; esac; done; fi
# GUARD_FAIL: every guard container (luxlint, luxarch, ...) reports a red.
if [ "$1" = run ] && [ -n "$GUARD_FAIL" ]; then case "$*" in *luxlint*|*luxarch*|*luxaudit*) exit 1 ;; esac; fi
exit 0
`;

// gh: the GitHub CLI (GH_STANDIN=yes: a stand-in whose --version prints nothing), authenticated
// (GH_AUTH=fail: not), no Release exists yet (GH_EXISTS=yes: a published one does; GH_EXISTS=draft: a
// draft does). `release create` succeeds, and `release view` then shows the Release unless GH_GHOST=yes.
const FAKE_GH = `#!/bin/sh
echo "gh $*" >> "$DOCKER_LOG"
created="$(dirname "$DOCKER_LOG")/gh-created"
if [ "$1" = --version ]; then [ "$GH_STANDIN" = yes ] || echo 'gh version 2.63.0 (2024-11-27)'; exit 0; fi
case "$1 $2" in
  "auth status") [ "$GH_AUTH" = fail ] && exit 1 ;;
  "release view")
    [ "$3" = --help ] && { echo '  -q, --jq expression   Filter JSON output'; echo '      --json fields     Output JSON'; exit 0; }
    if [ "$GH_EXISTS" = draft ]; then echo "$3 true"; exit 0; fi
    if [ "$GH_EXISTS" = yes ] || { [ -f "$created" ] && [ "$GH_GHOST" != yes ]; }; then echo "$3 false"; exit 0; fi
    exit 1 ;;
  "release create")
    : > "$created"
    # Keep what was published: the notes file gh was handed may be a temp file removed after.
    prev=; for a in "$@"; do [ "$prev" = --notes-file ] && cp "$a" "$(dirname "$DOCKER_LOG")/gh-notes"; prev=$a; done
    exit 0 ;;
esac
if [ "$1" = images ] && [ -n "$LOCAL_TAGS" ]; then echo "$LOCAL_TAGS"; exit 0; fi
if [ "$1" = run ] && [ -n "$GUARD_FAIL" ]; then exit 1; fi
exit 0
`;
// git as make sees it in the sandbox. origin's URL is a github.com repository (the Release names it),
// and its pushurl is the sandbox's bare repository, so pushes land there; `ls-remote origin` is sent
// there too (SANDBOX_ORIGIN), never to github.com. FAIL_STATUS=1: `status` fails (exit 128, nothing on
// stdout) while every other command works, as in a checkout git distrusts: the clean-tree check must
// refuse on the failure, not read empty as clean.
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const ORIGIN_URL = 'https://github.com/luxardolabs/luxmark.git';
const SANDBOX_GIT = `#!/bin/sh
if [ -n "$FAIL_STATUS" ]; then for a in "$@"; do [ "$a" = status ] && { echo 'fatal: detected dubious ownership' >&2; exit 128; }; done; fi
if [ "$1" = ls-remote ]; then
  shift; n=$#
  while [ "$n" -gt 0 ]; do a=$1; shift; [ "$a" = origin ] && a=\${SANDBOX_ORIGIN:?the sandbox git needs SANDBOX_ORIGIN}; set -- "$@" "$a"; n=$((n - 1)); done
  set -- ls-remote "$@"
fi
exec ${REAL_GIT} "$@"
`;

// tag: true (annotated, at HEAD, pushed to origin) | 'local' (at HEAD, never pushed) | false
// sub: the checkout's path under the sandbox (a path with spaces, say).
function sandbox({ tag = true, registry = 'reg.test', local, sub = 'luxmark' } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'luxmark-release-'));
  const dir = join(parent, sub);
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(root, 'Makefile'), join(dir, 'Makefile'));
  // The topology lives where the real repo keeps it: a gitignored Makefile.local. The block refuses a
  // REGISTRY from the shell or the command line, so it can only come from here.
  // `local` replaces that file's text; null leaves it out, as in a clean clone.
  if (local === undefined) writeFileSync(join(dir, 'Makefile.local'), `LUX_REGISTRY := ${registry}\nREGISTRY     := ${registry}\nPRIVATE_REGISTRY := ${registry}\n${GATE_LEGS}`);
  else if (local !== null) writeFileSync(join(dir, 'Makefile.local'), local);
  writeFileSync(join(dir, '.gitignore'), 'Makefile.local\n.env.prod\n');
  copyFileSync(join(root, 'compose.yml'), join(dir, 'compose.yml'));
  writeFileSync(join(dir, '.env.prod'), 'TAG=0\n');
  // The block refuses a Dockerfile the commit does not hold; the fake docker never builds it.
  writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
  writeFileSync(join(dir, 'VERSION'), `${VERSION}\n`);
  for (const [name, body] of [['docker', FAKE_DOCKER], ['gh', FAKE_GH], ['git', SANDBOX_GIT]]) {
    writeFileSync(join(parent, name), body);
    chmodSync(join(parent, name), 0o755);
  }
  mkdirSync(join(dir, 'src', 'release_notes'), { recursive: true });
  writeFileSync(join(dir, 'src', 'release_notes', `${VERSION}.md`), `# ${VERSION}\n`);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'sandbox');
  // The Release hangs off a tag on origin, so the sandbox has one.
  execFileSync('git', ['init', '-q', '--bare', join(parent, 'origin.git')]);
  git('remote', 'add', 'origin', ORIGIN_URL);
  git('config', 'remote.origin.pushurl', join(parent, 'origin.git'));
  if (tag) {
    git('tag', '-a', `v${VERSION}`, '-m', 'v');
    if (tag !== 'local') git('push', '-q', 'origin', `v${VERSION}`);
  }
  return { parent, dir };
}

function release({ manifest = 'notfound', scan = 'pass', plats = 'both', tag = true, setup = () => {}, args = [], fromParent = false, env = {}, target = 'release', registry = 'reg.test', failStatus = false, local, sub } = {}) {
  const sb = sandbox({ tag, registry, local, sub });
  setup(sb);
  const log = join(sb.parent, 'docker.log');
  writeFileSync(log, '');
  const makeArgs = fromParent ? ['-C', 'luxmark'] : [];
  const r = spawnSync('make', ['--no-print-directory', ...makeArgs, ...args, target], {
    cwd: fromParent ? sb.parent : sb.dir,
    encoding: 'utf8',
    env: { ...process.env, HOME: sb.parent, PATH: `${sb.parent}:${process.env.PATH}`, DOCKER_LOG: log, MANIFEST: manifest, SCAN: scan, PLATS: plats, SANDBOX_ORIGIN: join(sb.parent, 'origin.git'), FAIL_STATUS: failStatus ? '1' : '', ...env },
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const notesFile = join(sb.parent, 'gh-notes');
  const notes = existsSync(notesFile) ? readFileSync(notesFile, 'utf8') : null;
  return { ...sb, status: r.status, out: r.stdout + r.stderr, calls, notes, trace: calls.join('\n') };
}

// An older release, tagged on origin with its own notes: the version a stale MANUAL_VERSION would name.
function olderRelease(sb) {
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: sb.dir });
  writeFileSync(join(sb.dir, 'src', 'release_notes', '2026.10.0.md'), '# 2026.10.0\n');
  git('add', '-A');
  git('commit', '-qm', 'older notes');
  git('tag', '-a', 'v2026.10.0', '-m', 'v');
  git('push', '-q', 'origin', 'v2026.10.0');
}

const promotions = (calls) => calls.filter((c) => c.startsWith('docker buildx imagetools create'));
const builds = (calls) => calls.filter((c) => c.startsWith('docker buildx build') || c.startsWith('docker build '));
const scans = (calls) => calls.filter((c) => c.includes('--image-archive'));
const pushes = (calls) => calls.filter((c) => c.startsWith('docker push'));

test('a clean, tagged, unreleased candidate is built once, scanned, then created as :VERSION by digest', () => {
  const r = release();
  assert.equal(r.status, 0, r.out);
  const build = builds(r.calls);
  assert.equal(build.length, 1, r.trace);
  assert.match(build[0], /--platform linux\/amd64,linux\/arm64 --push/);
  assert.match(build[0], new RegExp(`-t ${PRIVATE}:candidate-[0-9a-f]{12} `), 'candidates go to the private registry only');
  assert.doesNotMatch(build[0], /ghcr\.io/, 'nothing unscanned may reach the public registry');
  assert.doesNotMatch(build[0], new RegExp(`:${VERSION}\\b`), 'the build must never push :VERSION directly');
  assert.match(build[0], new RegExp(`--build-arg BUILD_VERSION=${VERSION} `), 'the image carries its version');
  assert.match(build[0], /--build-arg BUILD_COMMIT=[0-9a-f]{7,} /, 'the image carries its commit');
  assert.match(build[0], / --target production /, 'the release ships the production stage, never the test one');
  assert.match(build[0], / -f Dockerfile -t \S+ \.$/, 'built from THIS tree');
  assert.deepEqual(pushes(r.calls), [], 'a multi-arch release pushes only through buildx and imagetools');
  const promote = promotions(r.calls);
  assert.deepEqual(promote, [`docker buildx imagetools create -t ${PRIVATE}:${VERSION} ${PRIVATE}@sha256:${HEX}`]);
  const lastScan = r.calls.lastIndexOf(scans(r.calls).at(-1));
  assert.ok(lastScan >= 0 && r.calls.indexOf(promote[0]) > lastScan, `every scan must run before :VERSION is created\n${r.trace}`);
});

test('a red gate refuses the release before anything is built', () => {
  const r = release({ env: { GUARD_FAIL: '1' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /REFUSING: make check is red on v/);
  assert.deepEqual([...builds(r.calls), ...promotions(r.calls)], [], r.trace);
});

test('make release publishes no GitHub Release: users pull from GHCR, so the Release follows release-public', () => {
  const r = release();
  assert.equal(r.status, 0, r.out);
  assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
});

test('release refuses a VERSION already on GHCR: a public version is never re-cut with a new digest', () => {
  const r = release({ env: { MANIFEST_EXISTS: `${GHCR}:` } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, new RegExp(`${GHCR}:${VERSION}`));
  assert.equal(builds(r.calls).length, 0, r.trace);
  assert.equal(promotions(r.calls).length, 0, r.trace);
});

test('every platform of the candidate digest is scanned, each against this repo\'s .luxaudit.toml', () => {
  const r = release({ fromParent: true });
  assert.equal(r.status, 0, r.out);
  for (const p of ['linux/amd64', 'linux/arm64']) {
    assert.ok(r.calls.includes(`docker pull -q --platform ${p} ${PRIVATE}@sha256:${HEX}`), `${p} not pulled by digest\n${r.trace}`);
    // Without --platform, `docker save` of a multi-arch digest is not pinned to the platform just pulled.
    assert.ok(r.calls.some((c) => c.startsWith(`docker save --platform ${p} ${PRIVATE}@sha256:${HEX} -o `)), `${p} not saved by platform\n${r.trace}`);
  }
  const s = scans(r.calls);
  assert.equal(s.length, 2, r.trace);
  for (const c of s) assert.ok(c.includes(`-v ${r.dir}:/repo `), `scan must mount the repo, not the caller's directory:\n${c}`);
});

const PUBLIC_OK = { target: 'release-public', env: { MANIFEST_EXISTS: `${PRIVATE}:` } };

test('make release writes nothing to GHCR and moves no :latest (it only reads GHCR, to refuse a public VERSION)', () => {
  const r = release();
  assert.equal(r.status, 0, r.out);
  // The gate reads each guard's own :latest, to refuse a stale pin.
  const reads = (c) => c.startsWith('docker manifest inspect ') || /\/lux(arch|lint|audit):latest( --version)?$/.test(c);
  assert.deepEqual(r.calls.filter((c) => !reads(c) && (c.includes('ghcr.io') || c.includes(':latest'))), [], r.trace);
});

test('release-public rescans the released digest, then creates GHCR :VERSION and :latest from it in one step', () => {
  const r = release(PUBLIC_OK);
  assert.equal(r.status, 0, r.out);
  assert.equal(builds(r.calls).length, 0, 'it never builds');
  const s = scans(r.calls);
  assert.equal(s.length, 2, `every platform is rescanned\n${r.trace}`);
  const promote = promotions(r.calls);
  // --prefer-index=false: a carbon copy, so the public :VERSION keeps the released digest.
  assert.deepEqual(promote, [`docker buildx imagetools create --prefer-index=false -t ${GHCR}:${VERSION} -t ${GHCR}:latest ${PRIVATE}@sha256:${HEX}`], r.trace);
  assert.ok(r.calls.indexOf(promote[0]) > r.calls.lastIndexOf(s.at(-1)), `the rescan runs before the copy\n${r.trace}`);
  const ghCreate = r.calls.findIndex((c) => c.startsWith('gh release create'));
  assert.ok(ghCreate > r.calls.indexOf(promote[0]), `the GitHub Release follows the public copy\n${r.trace}`);
  assert.equal(r.notes, `# ${VERSION}\n`, `it publishes this version's notes\n${r.trace}`);
});

test('release-public publishes nothing that would name the private registry', () => {
  for (const [env, why] of [[{ ATTESTED: 'attestation ' }, /carries a build attestation/], [{ IMAGE_NAMES: `https://${PRIVATE}` }, /names the private registry's host reg\.test/]]) {
    const r = release({ ...PUBLIC_OK, env: { ...PUBLIC_OK.env, ...env } });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, why);
    assert.deepEqual(promotions(r.calls), [], r.trace);
    assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
  }
});

test('every gh release call names origin\'s GitHub repository', () => {
  const r = release(PUBLIC_OK);
  assert.equal(r.status, 0, r.out);
  const calls = r.calls.filter((c) => c.startsWith('gh release view v') || c.startsWith('gh release create'));
  assert.ok(calls.length >= 2, r.trace);
  for (const c of calls) assert.match(c, / -R github\.com\/luxardolabs\/luxmark /, c);
});

test('an origin that is not a github.com repository is refused before anything is built', () => {
  const setup = (sb) => execFileSync('git', ['remote', 'set-url', 'origin', join(sb.parent, 'origin.git')], { cwd: sb.dir });
  const r = release({ setup });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /origin's URL is not a github\.com repository/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

test('a GH_REPO naming another repository is refused: the Release belongs to origin\'s', () => {
  const r = release({ ...PUBLIC_OK, env: { ...PUBLIC_OK.env, GH_REPO: 'someone/else' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /GH_REPO is 'someone\/else'/);
  assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
});

test('release-public refuses a VERSION already on GHCR unless PUBLIC_RESUME=1 is on the command line', () => {
  const r = release({ ...PUBLIC_OK, manifest: 'exists' });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /already PUBLISHED/);
  assert.deepEqual(promotions(r.calls), [], r.trace);
});

test('release-public PUBLIC_RESUME=1 moves :latest after a copy that wrote only :VERSION', () => {
  const r = release({ ...PUBLIC_OK, manifest: 'exists', args: ['PUBLIC_RESUME=1'] });
  assert.equal(r.status, 0, r.out);
  assert.equal(promotions(r.calls).filter((c) => c.includes(`${GHCR}:latest`)).length, 1, r.trace);
  assert.ok(!promotions(r.calls).some((c) => c.includes(`-t ${GHCR}:${VERSION} `)), `:VERSION is not copied again\n${r.trace}`);
});

test('PUBLIC_RESUME from the environment is refused: resuming is one run\'s choice on the command line', () => {
  const r = release({ ...PUBLIC_OK, manifest: 'exists', env: { ...PUBLIC_OK.env, PUBLIC_RESUME: '1' } });
  assert.notEqual(r.status, 0, r.out);
  assert.deepEqual(promotions(r.calls), [], r.trace);
});

test('a draft GitHub Release is refused, never reported as published', () => {
  const r = release({ ...PUBLIC_OK, env: { ...PUBLIC_OK.env, GH_EXISTS: 'draft' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /is a draft/);
  assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
});

test('a gh release create that exits 0 but leaves no Release fails the release', () => {
  const r = release({ ...PUBLIC_OK, env: { ...PUBLIC_OK.env, GH_GHOST: 'yes' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /does not show the Release/);
});

test('a gh that is not the GitHub CLI is refused before anything is built', () => {
  const r = release({ env: { GH_STANDIN: 'yes' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /is not the GitHub CLI/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

test('release-public copies nothing when the rescan fails', () => {
  const r = release({ ...PUBLIC_OK, scan: 'fail' });
  assert.notEqual(r.status, 0, r.out);
  assert.deepEqual(promotions(r.calls), [], r.trace);
});

test('release-public refuses a VERSION that make release has not created', () => {
  const r = release({ target: 'release-public' });
  assert.notEqual(r.status, 0, r.out);
  assert.deepEqual(promotions(r.calls), [], r.trace);
});

test('release-public never rolls :latest back to an older release', () => {
  const r = release({
    ...PUBLIC_OK,
    setup: (sb) => {
      const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: sb.dir });
      git('tag', '-a', 'v9999.12.0', '-m', 'v');
      git('push', '-q', 'origin', 'v9999.12.0');
    },
  });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /origin's newest is v9999\.12\.0/);
  assert.deepEqual(promotions(r.calls), [], r.trace);
});

// Nothing skips :latest: PUBLIC_LATEST= is refused whatever the tags say, here or on origin.
const tagged = (where) => (sb) => {
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: sb.dir });
  git('tag', '-a', 'v9999.12.0', '-m', 'v');
  if (where === 'origin') git('push', '-q', 'origin', 'v9999.12.0');
  if (where === 'origin only') { git('push', '-q', 'origin', 'v9999.12.0'); git('tag', '-d', 'v9999.12.0'); }
};
for (const [name, setup] of [
  ['VERSION is the newest release', () => {}],
  ['a newer tag exists only in this checkout', tagged('local')],
  ['a newer tag exists here and on origin', tagged('origin')],
  ['a newer tag exists only on origin', tagged('origin only')],
]) {
  for (const spelling of ['PUBLIC_LATEST=', 'PUBLIC_LATEST =', 'PUBLIC_LATEST+=']) {
    test(`release-public ${spelling} is refused (${name}): :latest always moves`, () => {
      const r = release({ ...PUBLIC_OK, args: [spelling], setup });
      assert.notEqual(r.status, 0, r.out);
      assert.deepEqual(promotions(r.calls), [], r.trace);
    });
  }
}

for (const args of [['VERSION=0.0.1'], ['PUBLIC_RESUME=1', 'VERSION=0.0.1'], ['PUBLIC_RESUME=2'], ['PUBLIC_RESUME:=1']]) {
  test(`release-public takes no other variables from the command line (${args.join(' ')})`, () => {
    const r = release({ ...PUBLIC_OK, manifest: 'exists', args });
    assert.notEqual(r.status, 0, r.out);
    assert.deepEqual(promotions(r.calls), [], r.trace);
  });
}

for (const arg of ['PUBLIC_REGISTRY=', 'RELEASE_NOTES=Dockerfile']) {
  test(`make gh-release ${arg} is refused: the Release takes its registry and notes only from the makefiles`, () => {
    const r = release({ target: 'gh-release', args: [arg], env: { MANIFEST_EXISTS: `${GHCR}:` } });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /takes no variables from the command line/);
    assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
  });
}

for (const [name, opts] of [
  ['make -k release-public gh-release', { args: ['-k', 'gh-release'] }],
  ['MAKEFLAGS=k exported, make release-public gh-release', { args: ['gh-release'], env: { MAKEFLAGS: 'k' } }],
  ['make -k release', { args: ['-k'], target: 'release', env: {} }],
]) {
  test(`${name} is refused: -k would carry on past a failed release step into the next one`, () => {
    const r = release({ ...PUBLIC_OK, ...opts, env: { ...PUBLIC_OK.env, ...opts.env } });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /make -k carries on/);
    assert.deepEqual(anyPush(r.calls), [], r.trace);
    assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
  });
}

for (const target of ['gh-release', 'release', 'release-public']) {
  test(`MANUAL_VERSION from the environment is refused for make ${target}: VERSION is the VERSION file`, () => {
    const r = release({ target, setup: olderRelease, env: { MANIFEST_EXISTS: `${GHCR}:`, MANUAL_VERSION: '2026.10.0' } });
    assert.notEqual(r.status, 0, r.out);
    assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
    assert.deepEqual(anyPush(r.calls), [], r.trace);
  });
}

// A flag written into Makefile.local is in effect for the run, but GNU make 4.3 keeps it as written
// (`-kj4`, `--kee`), so the lock refuses any change a makefile makes to MAKEFLAGS.
const LOCAL = `LUX_REGISTRY := reg.test\nREGISTRY     := reg.test\nPRIVATE_REGISTRY := reg.test\n${GATE_LEGS}`;
const CHANGED_FLAGS = /a makefile changes make's flags/;
for (const [line, target] of [
  ['MAKEFLAGS += -k', 'release-public'],
  ['MAKEFLAGS += --keep-going', 'release-public'],
  ['MAKEFLAGS += --kee', 'release-public'],
  ['MAKEFLAGS += -sk', 'release-public'],
  ['MAKEFLAGS += -kj4', 'release-public'],
  ['MAKEFLAGS += -kL', 'release-public'],
  ['MAKEFLAGS += -kOtarget', 'release-public'],
  ['MAKEFLAGS := -k', 'release-public'],
  ['override MAKEFLAGS += -k', 'release-public'],
  ['MAKEFLAGS += -i', 'release'],
  ['MAKEFLAGS += -ij4', 'release'],
  ['MAKEFLAGS += --ignore-errors', 'release'],
  ['MAKEFLAGS += -e', 'release'],
  ['MAKEFLAGS += -s', 'release'],
  ['MAKEFLAGS += -j2', 'gh-release'],
]) {
  test(`${line} in Makefile.local is refused for make ${target}`, () => {
    const r = release({ ...PUBLIC_OK, target, local: `${LOCAL}${line}\n` });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, CHANGED_FLAGS);
    assert.deepEqual(anyPush(r.calls), [], r.trace);
    assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
  });
}


for (const sub of ['a b/luxmark', 'a  b/luxmark']) {
  test(`make lint runs in a checkout whose path is "${sub}"`, () => {
    const r = release({ target: 'lint', sub });
    assert.equal(r.status, 0, r.out);
  });
}

test('make lint runs with a required Makefile.local include generated from the caller\'s environment', () => {
  const local = `${LOCAL}include site.mk\nsite.mk:\n\t@test -n "$$SITE_NODE" && printf 'SITE := %s\\n' "$$SITE_NODE" > $@\n`;
  const r = release({ target: 'lint', local, env: { SITE_NODE: 'node-a' } });
  assert.equal(r.status, 0, r.out);
});

test('other special targets in Makefile.local leave a release alone', () => {
  const r = release({ local: `${LOCAL}.DELETE_ON_ERROR:\n.SECONDEXPANSION:\n` });
  assert.equal(r.status, 0, r.out);
  assert.equal(promotions(r.calls).length, 1, r.trace);
});

test('MAKEFLAGS += -ij4 in Makefile.local: prod-deploy of an unpublished VERSION sends nothing to the node', () => {
  const r = release({ target: 'prod-deploy', local: `${PROD_LOCAL}MAKEFLAGS += -ij4\n`, setup: fakeRemote });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, CHANGED_FLAGS);
  assert.deepEqual(r.calls.filter((c) => c.startsWith('ssh')), [], r.trace);
});

for (const [name, opts] of [
  ['make -s -j2 --no-print-directory release', { args: ['-s', '-j2', '--no-print-directory'] }],
  ['a parent make\'s MAKEFLAGS=w', { env: { MAKEFLAGS: 'w', MAKELEVEL: '1' } }],
  ['MAKEFLAGS=s in the environment', { env: { MAKEFLAGS: 's' } }],
]) {
  test(`flags from the command line or the environment still release (${name})`, () => {
    const r = release(opts);
    assert.equal(r.status, 0, r.out);
    assert.equal(promotions(r.calls).length, 1, r.trace);
  });
}

for (const spelling of ['MANUAL_VERSION := 2026.10.0', 'override MANUAL_VERSION := 2026.10.0', 'export MANUAL_VERSION := 2026.10.0']) {
  test(`${spelling} in Makefile.local is refused for make gh-release: VERSION is the VERSION file`, () => {
    const r = release({ target: 'gh-release', setup: olderRelease, local: `${LOCAL}${spelling}\n`, env: { MANIFEST_EXISTS: `${GHCR}:` } });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /MANUAL_VERSION comes from/);
    assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
  });
}

test('make gh-release publishes no Release while GHCR has no :VERSION', () => {
  const r = release({ target: 'gh-release' });
  assert.notEqual(r.status, 0, r.out);
  assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
});

test('PUBLIC_RESUME=1 in an exported MAKEFLAGS is refused: it is this make\'s own command line or nothing', () => {
  const r = release({ ...PUBLIC_OK, manifest: 'exists', env: { ...PUBLIC_OK.env, MAKEFLAGS: 'PUBLIC_RESUME=1' } });
  assert.notEqual(r.status, 0, r.out);
  assert.deepEqual(promotions(r.calls), [], r.trace);
});

test('PUBLIC_RESUME=1 is refused beside any goal but release-public', () => {
  const r = release({ args: ['PUBLIC_RESUME=1'] });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /takes no variables from the command line/);
  assert.equal(anyPush(r.calls).length, 0, r.trace);
});

test('a failed scan never creates :VERSION', () => {
  const r = release({ scan: 'fail' });
  assert.notEqual(r.status, 0);
  assert.equal(promotions(r.calls).length, 0, r.trace);
});

test('make -i cannot skip past a failed scan into a promotion', () => {
  const r = release({ scan: 'fail', args: ['-i'] });
  assert.equal(promotions(r.calls).length, 0, r.trace);
});

test('a candidate missing a platform is refused, never promoted', () => {
  const r = release({ plats: 'amd64only' });
  assert.notEqual(r.status, 0);
  assert.equal(promotions(r.calls).length, 0, r.trace);
});

test('a VERSION already released is refused before anything is built', () => {
  const r = release({ manifest: 'exists' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /already PUBLISHED/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

test('make -i cannot skip past an already-released VERSION into a build', () => {
  const r = release({ manifest: 'exists', args: ['-i'] });
  assert.equal(builds(r.calls).length, 0, r.trace);
  assert.equal(promotions(r.calls).length, 0, r.trace);
});

test('an unreachable registry fails closed (never reads as unreleased)', () => {
  const r = release({ manifest: 'unreachable' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /cannot verify/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

test('a VERSION not tagged at HEAD is refused before anything is built', () => {
  const r = release({ tag: false });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /not tagged at HEAD/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

test('no candidate build reads or writes a registry cache', () => {
  // A registry cache is written DURING the build, before the scan, and this image (nginx + ~450KB of
  // static files) gains nothing from one. Owner decision 2026-10-10: no build cache.
  for (const target of ['release', 'docker-build-local']) {
    const build = builds(release({ target }).calls);
    assert.equal(build.length, 1);
    assert.doesNotMatch(build[0], /--cache-(to|from)|BUILDKIT_INLINE_CACHE/, `${target}: ${build[0]}`);
  }
});

test('a dirty working tree is refused before anything is built', () => {
  const r = release({ setup: (s) => writeFileSync(join(s.dir, 'stray.txt'), 'uncommitted\n') });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /working tree is dirty/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

// A checkout git cannot read is refused at the block's first git read (is the makefile tracked?),
// before the clean-tree check: a git that cannot answer never reads as "tracked" or "clean".
for (const [name, setup] of [
  ['a dirty checkout git distrusts (another uid)', (s) => {
    writeFileSync(join(s.dir, 'stray.txt'), 'uncommitted\n');
    execFileSync('chown', ['-R', '4242:4242', s.dir]);
  }],
  ['a checkout whose HEAD git cannot read', (s) => writeFileSync(join(s.dir, '.git', 'HEAD'), 'garbage\n')],
]) {
  test(`${name} is refused before anything is built`, () => {
    const r = release({ env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, setup });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /default makefile \(Makefile\) is not tracked by git/);
    assert.equal(builds(r.calls).length, 0, r.trace);
  });
}

test('a tag that exists only locally is refused before anything is built (the Release hangs off origin\'s tag)', () => {
  const r = release({ tag: 'local' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /is not on origin/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

test('an unauthenticated gh is refused before anything is built (never an image with no Release)', () => {
  const r = release({ env: { GH_AUTH: 'fail' } });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /gh is not authenticated/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

test('an unset registry is refused before anything is built', () => {
  const r = release({ registry: '' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /REGISTRY is empty/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

test('a git status that FAILS is refused by the clean-tree check itself, not by a later one', () => {
  const r = release({ failStatus: true });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /git status failed/);
  assert.equal(builds(r.calls).length, 0, r.trace);
});

test('an unreadable candidate digest is refused: nothing is pulled, scanned or promoted', () => {
  const r = release({ env: { DIGEST_OUT: 'not-a-digest' } });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /could not read the digest/);
  assert.equal(scans(r.calls).length, 0, r.trace);
  assert.equal(promotions(r.calls).length, 0, r.trace);
});

test('an existing GitHub Release is left as it is (a Release, like its tag, is immutable)', () => {
  const r = release({ ...PUBLIC_OK, env: { ...PUBLIC_OK.env, GH_EXISTS: 'yes' } });
  assert.equal(r.status, 0, r.out);
  assert.ok(!r.calls.some((c) => c.startsWith('gh release create')), r.trace);
});

test('every file .gitignore ignores is kept out of the image\'s build context, at any depth', () => {
  // `git status` never lists an ignored file, so the clean-tree refusal cannot see one; only
  // .dockerignore keeps it out of the image (a stray src/js/notes.tmp was served by a real build).
  const ignored = readFileSync(join(root, '.gitignore'), 'utf8').split('\n').map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('!') && !l.slice(0, -1).includes('/'));
  const docker = new Set(readFileSync(join(root, '.dockerignore'), 'utf8').split('\n').map((l) => l.trim()));
  const missing = ignored.filter((p) => !docker.has(`**/${p}`));
  assert.deepEqual(missing, [], 'add **/<pattern> to .dockerignore');
});

test('local agent files are kept out of the build context at any depth', () => {
  // Claude Code reads a CLAUDE.md or .claude/ in any directory, and the owner keeps them out of git;
  // a root-only pattern lets src/js/CLAUDE.md reach the image through `COPY src/js/`.
  const docker = new Set(readFileSync(join(root, '.dockerignore'), 'utf8').split('\n').map((l) => l.trim()));
  const missing = ['**/CLAUDE.md', '**/CLAUDE.local.md', '**/AGENTS.md', '**/.claude/', '**/Makefile.local'].filter((p) => !docker.has(p));
  assert.deepEqual(missing, [], 'add these to .dockerignore');
});

// Every build-context source a COPY or ADD names, as Docker reads the Dockerfile: comment lines
// dropped before continuations join, flags dropped, shell or JSON form, every word but the
// destination, a leading ./ removed. A COPY --from reads another stage, not the context.
function dockerfileSources(text) {
  return text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    .replace(/\\\n/g, ' ').split('\n').map((l) => l.trim())
    .filter((l) => /^(COPY|ADD)\s/i.test(l))
    .flatMap((l) => {
      const words = l.split(/\s+/).slice(1);
      const flags = [];
      while (words.length && words[0].startsWith('--')) flags.push(words.shift());
      if (flags.some((f) => f.startsWith('--from'))) return [];
      const rest = words.join(' ');
      const args = rest.startsWith('[') ? JSON.parse(rest) : words;
      return args.slice(0, -1).map((w) => w.replace(/^\.\//, ''));
    });
}

test('dockerfileSources reads every source of a COPY or ADD', () => {
  const text = [
    'COPY docker/a.conf /etc/',
    'COPY --chown=nginx:nginx docker/b.conf /etc/',
    'COPY docker/c.conf docker/d.conf /etc/',
    'ADD --link docker/e.conf \\',
    '    /etc/',
    'COPY ["docker/f.conf", "/etc/"]',
    'COPY --from=build docker/not-context.conf /usr/share/',
    'COPY ./docker/g.conf /etc/',
    'COPY --chown=nginx:nginx ["docker/h.conf", "/etc/"]',
    'COPY docker/i.conf \\',
    '# a comment inside the continued instruction',
    '    docker/j.conf /etc/',
    '# a comment that ends in a backslash \\',
    'COPY docker/k.conf /etc/',
  ].join('\n');
  assert.deepEqual(dockerfileSources(text).filter((s) => s.startsWith('docker/')),
    ['docker/a.conf', 'docker/b.conf', 'docker/c.conf', 'docker/d.conf', 'docker/e.conf', 'docker/f.conf',
      'docker/g.conf', 'docker/h.conf', 'docker/i.conf', 'docker/j.conf', 'docker/k.conf']);
});

// What is wrong with the docker/ allowlist: it must name exactly the single files the Dockerfile
// copies from docker/. A directory or glob entry admits whatever local file sits under it.
function dockerAllowlistProblems(ignoreText, dockerfileText, isDir) {
  const lines = ignoreText.split('\n').map((l) => l.trim());
  const problems = [];
  if (!lines.includes('docker/*')) problems.push('exclude docker/* in .dockerignore');
  const allowed = lines.filter((l) => l.startsWith('!docker/')).map((l) => l.slice(1));
  const copied = [...new Set(dockerfileSources(dockerfileText).filter((s) => s.startsWith('docker/')))];
  if (copied.length === 0) problems.push('the Dockerfile copies nothing from docker/');
  for (const p of [...allowed, ...copied]) {
    if (/[*?[]/.test(p) || p.endsWith('/') || isDir(p)) problems.push(`${p}: a directory or glob, not one file`);
  }
  const a = [...allowed].sort().join('\n');
  const c = [...copied].sort().join('\n');
  if (a !== c) problems.push(`allowlist ${JSON.stringify(allowed)} is not the Dockerfile's docker/ sources ${JSON.stringify(copied)}`);
  return problems;
}

test('a docker/ directory or glob in the Dockerfile and the allowlist is refused', () => {
  const ignore = 'docker/*\n!docker/conf.d/\n';
  const dockerfile = 'COPY docker/conf.d/ /etc/nginx/conf.d/\n';
  assert.notDeepEqual(dockerAllowlistProblems(ignore, dockerfile, () => false), []);
  const bare = 'docker/*\n!docker/conf.d\n';
  const bareCopy = 'COPY docker/conf.d /etc/nginx/conf.d/\n';
  assert.notDeepEqual(dockerAllowlistProblems(bare, bareCopy, (p) => p === 'docker/conf.d'), []);
  const glob = 'docker/*\n!docker/*.conf\n';
  assert.notDeepEqual(dockerAllowlistProblems(glob, 'COPY docker/*.conf /etc/\n', () => false), []);
  // Control: one exact file on both sides.
  assert.deepEqual(dockerAllowlistProblems('docker/*\n!docker/a.conf\n', 'COPY docker/a.conf /etc/\n', () => false), []);
});

test('the build context holds only the docker/ files the Dockerfile copies', () => {
  // docker/ also holds local-only config (production site files) that git never sees, so the
  // context takes docker/ as an allowlist of exactly what the image needs.
  const isDir = (p) => existsSync(join(root, p)) && statSync(join(root, p)).isDirectory();
  const problems = dockerAllowlistProblems(readFileSync(join(root, '.dockerignore'), 'utf8'),
    readFileSync(join(root, 'Dockerfile'), 'utf8'), isDir);
  assert.deepEqual(problems, []);
});

test('src/ reaches the build context as a list of single files, holding every file the page loads', () => {
  // The Dockerfile copies src/css/, src/js/ and src/images/ whole, so a glob here lets a stray
  // `src/js/app (copy).js` into the image, and a module missing here is a 404 in it.
  const lines = readFileSync(join(root, '.dockerignore'), 'utf8').split('\n').map((l) => l.trim());
  assert.ok(lines.includes('src/**'), 'exclude src/** in .dockerignore');
  const allowed = lines.filter((l) => l.startsWith('!src/')).map((l) => l.slice(1));
  for (const p of allowed) {
    assert.ok(!/[*?[]/.test(p) && statSync(join(root, p)).isFile(), `${p}: not one file`);
  }
  const page = readFileSync(join(root, 'src/index.html'), 'utf8');
  const needed = new Set(['src/index.html', 'src/welcome-to-luxmark.md']);
  for (const m of page.matchAll(/(?:src|href)="(?!https?:|#|data:|mailto:)([^"]+)"/g)) needed.add(`src/${m[1].split('?')[0]}`);
  for (const f of needed) {
    if (!f.endsWith('.js')) continue;
    for (const m of readFileSync(join(root, f), 'utf8').matchAll(/from '\.\/([^']+)'/g)) needed.add(`src/js/${m[1]}`);
  }
  assert.ok([...needed].filter((f) => f.endsWith('.js')).length >= 5, 'found the modules');
  assert.deepEqual([...needed].filter((f) => !allowed.includes(f)), [], 'add these to .dockerignore');
});

const anyPush = (calls) => builds(calls).concat(promotions(calls), pushes(calls));

for (const host of ['ghcr.io', 'docker.io']) {
  test(`a REGISTRY on a public host (${host}) is refused: an unscanned candidate never leaves the private registry`, () => {
    const r = release({ local: `LUX_REGISTRY := reg.test\nREGISTRY     := ${host}\nPRIVATE_REGISTRY := reg.test\n` });
    assert.notEqual(r.status, 0, r.out);
    assert.equal(anyPush(r.calls).length, 0, r.trace);
  });
}

test('a Makefile.local without REGISTRY is refused before anything is built', () => {
  const r = release({ local: 'LUX_REGISTRY := reg.test\n' });
  assert.notEqual(r.status, 0, r.out);
  assert.equal(anyPush(r.calls).length, 0, r.trace);
});

for (const arg of ['LUXAUDIT_IMAGE=evil.example/always-pass:1', 'LUX_REGISTRY=evil.example']) {
  test(`the command line cannot choose the scanner (${arg.split('=')[0]})`, () => {
    const r = release({ args: [arg] });
    assert.deepEqual(r.calls.filter((c) => c.includes('evil.example')), [], r.trace);
  });
}

test('the command line cannot forge the commit the image says it was built from', () => {
  const r = release({ args: ['BUILD_COMMIT=0000000'] });
  assert.ok(!builds(r.calls).some((c) => c.includes('BUILD_COMMIT=0000000')), r.trace);
});

test('the command line cannot inject a build arg through BUILD_DATE', () => {
  const r = release({ args: ['BUILD_DATE=x --build-arg EVIL=1'] });
  assert.ok(!builds(r.calls).some((c) => c.includes('EVIL=1')), r.trace);
});

test('guard-upgrade refuses without REGISTRY, and never falls back to an older local image', () => {
  const r = release({ target: 'guard-upgrade', local: 'LUX_REGISTRY := reg.test\n', env: { LOCAL_TAGS: '0.1.0' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /REGISTRY is empty: add it/);
  assert.equal(readFileSync(join(r.dir, 'Makefile'), 'utf8'), readFileSync(join(root, 'Makefile'), 'utf8'));
});

test('a Makefile.local without PRIVATE_REGISTRY is refused before anything is built', () => {
  const r = release({ local: 'LUX_REGISTRY := reg.test\nREGISTRY     := ghcr.io\n' });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /PRIVATE_REGISTRY is empty/);
  assert.equal(anyPush(r.calls).length, 0, r.trace);
});

// No make flag skips the release's preconditions: they are checked at parse time.
const PUBLIC_LOCAL = 'LUX_REGISTRY := reg.test\nREGISTRY     := ghcr.io\n';
const ghcrPushes = (calls) => anyPush(calls).filter((c) => c.includes('ghcr.io'));
for (const [name, opts] of [
  ['make -i release', { args: ['-i'] }],
  ['make release -o <a prerequisite>', { args: ['-o', 'buildx-setup'] }],
  ['MAKEFLAGS=i in the environment', { env: { MAKEFLAGS: 'i' } }],
  ['make -i publish-sha', { args: ['-i'], target: 'publish-sha', tag: false }],
  ['make -i dev-deploy', { args: ['-i'], target: 'dev-deploy', tag: false }],
]) {
  test(`${name} cannot push a candidate past a missing PRIVATE_REGISTRY`, () => {
    const r = release({ local: PUBLIC_LOCAL, ...opts });
    assert.notEqual(r.status, 0, r.out);
    assert.deepEqual(ghcrPushes(r.calls), [], r.trace);
  });
}

// Every release input is the makefiles' own: the command line changes none of them.
for (const arg of [
  'LUXAUDIT_VERSION=0.1.0',
  'BUILD_ARGS=--build-arg BUILD_COMMIT=0000000 --target builder',
  'BUILD_ARGS=--build-arg=BUILD_COMMIT=0000000 --target test',
  'DOCKERFILE=Other.Dockerfile',
  'BUILD_CONTEXT=src',
]) {
  test(`the command line cannot set ${arg.split('=')[0]} for a release (${arg})`, () => {
    const r = release({ args: [arg] });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /takes no variables from the command line/);
    assert.equal(anyPush(r.calls).length, 0, r.trace);
  });
}

test('LUX_REGISTRY from the environment cannot choose the scanner', () => {
  const r = release({ local: 'REGISTRY     := reg.test\nPRIVATE_REGISTRY := reg.test\n', env: { LUX_REGISTRY: 'evil.example' } });
  assert.notEqual(r.status, 0, r.out);
  assert.deepEqual(r.calls.filter((c) => c.includes('evil.example')), [], r.trace);
});

test('make -e release is refused: the environment never overrides the makefiles', () => {
  const r = release({ args: ['-e'], env: { DOCKERFILE: 'Other.Dockerfile' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /make -e lets the environment override/);
  assert.equal(anyPush(r.calls).length, 0, r.trace);
});


for (const [target, arg] of [['status', 'LUXARCH_VERSION=0.1.0'], ['status', 'LUXLINT_IMAGE=evil.example/pass:1'], ['check', 'CHECK_LEGS=test'], ['arch', 'LUXARCH_IMAGE=evil.example/pass:1']]) {
  test(`make ${target} ${arg} is refused: the guards and the gate's legs are the makefile's`, () => {
    const r = release({ target, args: [arg] });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /takes no variables from the command line/);
    assert.deepEqual(r.calls.filter((c) => c.includes('evil.example') || c.includes(':0.1.0')), [], r.trace);
  });
}

test('CHECK_LEGS from the environment is refused', () => {
  const r = release({ target: 'check', local: LOCAL.replace(GATE_LEGS, ''), env: { CHECK_LEGS: 'test' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /CHECK_LEGS comes from the environment/);
});

test('every guard runs through GUARD_RUN, and nothing mounts $(PWD)', () => {
  const mk = readFileSync(join(root, 'Makefile'), 'utf8');
  for (const target of ['honest', 'lint', 'format', 'arch', 'audit']) {
    const recipe = mk.split(`\n${target}:`)[1].split('\n\n')[0];
    assert.match(recipe, /\n\t\$\(GUARD_RUN\) /, `${target} must run its guard through $(GUARD_RUN)`);
  }
  assert.doesNotMatch(mk, /-v \$\(PWD\)/, 'a $(PWD) mount reads the shell\'s directory, not this checkout');
});

test('make -i lint is refused: a failed guard could not fail it', () => {
  const r = release({ target: 'lint', args: ['-i'], env: { GUARD_FAIL: '1' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /make -i ignores every failure/);
});

test('make -e lint is refused: the environment cannot choose the guard image', () => {
  const r = release({ target: 'lint', args: ['-e'], env: { LUXLINT_IMAGE: 'evil.example/pass:1' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /make -e lets the environment override/);
  assert.deepEqual(r.calls.filter((c) => c.includes('evil.example')), [], r.trace);
});

test('on a clean clone, LUX_REGISTRY from the environment cannot choose the guard make lint runs', () => {
  const r = release({ target: 'lint', local: null, env: { LUX_REGISTRY: 'evil.example' } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /LUX_REGISTRY comes from the environment/);
  assert.deepEqual(r.calls.filter((c) => c.includes('evil.example')), [], r.trace);
});

test('the release publishes its own notes, never a file the environment names', () => {
  const r = release({ ...PUBLIC_OK, env: { ...PUBLIC_OK.env, RELEASE_NOTES: 'Dockerfile' } });
  assert.equal(r.status, 0, r.out);
  const create = r.calls.filter((c) => c.startsWith('gh release create'));
  assert.equal(create.length, 1, r.trace);
  assert.equal(r.notes, `# ${VERSION}\n`, `it publishes this version's notes, not the Dockerfile\n${r.trace}`);
});

// A standalone `make gh-release`, the block's recovery for a missing Release: every public ref exists.
const GH_ALONE = { target: 'gh-release', manifest: 'exists' };
const ghCreates = (r) => r.calls.filter((c) => c.startsWith('gh release create'));

// gh-release publishes only when public :VERSION (and :latest) hold the released digest.
test('make gh-release with public :VERSION and :latest at the released digest publishes the Release', () => {
  const r = release(GH_ALONE);
  assert.equal(r.status, 0, r.out);
  assert.equal(ghCreates(r).length, 1, r.trace);
});

test('make gh-release with GHCR :VERSION at another digest than the release publishes no Release', () => {
  const r = release({ ...GH_ALONE, env: { DIGEST_GHCR: 'cd'.repeat(32) } });
  assert.notEqual(r.status, 0, r.out);
  assert.deepEqual(ghCreates(r), [], r.trace);
  assert.match(r.out, /PUBLISHED at another digest/);
});

// The partial copy: public :VERSION written, :latest still on the previous release.
test('make gh-release with GHCR :latest still on the previous release publishes no Release', () => {
  const r = release({ ...GH_ALONE, env: { DIGEST_LATEST: 'cd'.repeat(32) } });
  assert.notEqual(r.status, 0, r.out);
  assert.deepEqual(ghCreates(r), [], r.trace);
  assert.match(r.out, /release-public PUBLIC_RESUME=1/);
});

// The Release publishes the notes v<VERSION> holds, never the working tree's.
test('make gh-release publishes the tagged notes, not an uncommitted edit to them', () => {
  const setup = ({ dir }) => writeFileSync(join(dir, 'src', 'release_notes', `${VERSION}.md`), '# edited, uncommitted\n');
  const r = release({ ...GH_ALONE, setup });
  assert.equal(r.status, 0, r.out);
  assert.equal(ghCreates(r).length, 1, r.trace);
  assert.equal(r.notes, `# ${VERSION}\n`, r.trace);
});

test('make gh-release publishes the tagged notes, not ones rewritten in a commit after the tag', () => {
  const setup = ({ dir }) => {
    writeFileSync(join(dir, 'src', 'release_notes', `${VERSION}.md`), '# rewritten after the tag\n');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'later notes'], { cwd: dir });
  };
  const r = release({ ...GH_ALONE, setup });
  assert.equal(r.status, 0, r.out);
  assert.equal(ghCreates(r).length, 1, r.trace);
  assert.equal(r.notes, `# ${VERSION}\n`, r.trace);
});

const PROD_LOCAL = 'LUX_REGISTRY := reg.test\nPROD_JUMP := jump.test\nPROD_NODE := 10.9.9.9\nPROD_DIR := /opt/x\nPROD_URL := http://127.0.0.1:9\n';
const fakeRemote = ({ parent }) => {
  for (const n of ['ssh', 'curl']) {
    writeFileSync(join(parent, n), `#!/bin/sh\necho "${n} $*" >> "$DOCKER_LOG"\n${n === 'ssh' ? 'cat >> "$DOCKER_LOG"\n' : ''}echo '{"version":"0"}'\n`);
    chmodSync(join(parent, n), 0o755);
  }
};

// Ignoring a failed recipe line (`.IGNORE` in a makefile, however it is switched on) never gets a
// deploy past its own refusal: prod-deploy is one shell command, so the refusal ends it.
const NOT_PUBLISHED = /is not published/;
const sshCalls = (r) => r.calls.filter((c) => c.startsWith('ssh'));
for (const [name, opts] of [
  ['.IGNORE: in Makefile.local', { local: `${PROD_LOCAL}.IGNORE:\n` }],
  ['.IGNORE: prod-deploy in Makefile.local', { local: `${PROD_LOCAL}.IGNORE: prod-deploy\n` }],
  ['.IGNORE: prod-sync prod-deploy in Makefile.local', { local: `${PROD_LOCAL}.IGNORE: prod-sync prod-deploy\n` }],
  ['a .IGNORE declared only for prod-* goals', { local: `${PROD_LOCAL}ifneq ($(filter prod-%,$(MAKECMDGOALS)),)\n.IGNORE: prod-deploy\nendif\n` }],
  ['a .IGNORE switched on by a command-line variable', { local: `${PROD_LOCAL}ifdef SKIPCHECK\n.IGNORE: prod-deploy\nendif\n`, args: ['SKIPCHECK=1'] }],
  ['a .IGNORE switched on through make -e', { local: `${PROD_LOCAL}STRICT := yes\nifneq ($(STRICT),yes)\n.IGNORE: prod-deploy\nendif\n`, args: ['-e'], env: { STRICT: 'no' } }],
  ['a .IGNORE in a site makefile the environment names', {
    local: `${PROD_LOCAL}-include $(LUXMARK_SITE_MK)\n`, env: { LUXMARK_SITE_MK: '../site.mk' },
    extra: (sb) => writeFileSync(join(sb.parent, 'site.mk'), '.IGNORE: prod-deploy\n'),
  }],
  ...['conf', 'my conf'].map((d) => [`a .IGNORE in the Makefile.local that make -I "../${d}" finds`, {
    local: null, args: ['-I', `../${d}`],
    extra: (sb) => { mkdirSync(join(sb.parent, d)); writeFileSync(join(sb.parent, d, 'Makefile.local'), `${PROD_LOCAL}.IGNORE: prod-deploy\n`); },
  }]),
]) {
  test(`${name}: prod-deploy of an unpublished VERSION refuses and sends nothing to the node`, () => {
    const { extra = () => {}, ...rest } = opts;
    const r = release({ target: 'prod-deploy', ...rest, setup: (sb) => { fakeRemote(sb); extra(sb); } });
    assert.match(r.out, NOT_PUBLISHED);
    assert.deepEqual(sshCalls(r), [], r.trace);
  });
}

test('a site guard in Makefile.local that a prod-deploy command-line variable satisfies lets the deploy through', () => {
  const local = `${PROD_LOCAL}ifneq ($(filter prod-deploy,$(MAKECMDGOALS)),)\nifneq ($(CONFIRM),yes)\n$(error pass CONFIRM=yes to deploy)\nendif\nendif\n`;
  const live = (sb) => {
    writeFileSync(join(sb.parent, 'ssh'), '#!/bin/sh\necho "ssh $*" >> "$DOCKER_LOG"\ncat >> "$DOCKER_LOG"\n');
    writeFileSync(join(sb.parent, 'curl'), `#!/bin/sh\necho "curl $*" >> "$DOCKER_LOG"\nfor a in "$@"; do [ "$prev" = -o ] && out=$a; prev=$a; done\necho '{"version":"${VERSION}","commit":"abc1234"}' > "$out"; printf 200\n`);
    for (const n of ['ssh', 'curl']) chmodSync(join(sb.parent, n), 0o755);
  };
  const refused = release({ target: 'prod-deploy', local, setup: live, env: { MANIFEST_EXISTS: `${GHCR}:` } });
  assert.match(refused.out, /pass CONFIRM=yes to deploy/);
  const r = release({ target: 'prod-deploy', local, setup: live, args: ['CONFIRM=yes'], env: { MANIFEST_EXISTS: `${GHCR}:` } });
  assert.equal(r.status, 0, r.out);
  assert.ok(sshCalls(r).length > 0, r.trace);
});
test('prod-deploy refuses an image built from another commit: a rollback runs from its own tag', () => {
  const r = release({ target: 'prod-deploy', args: ['MANUAL_VERSION=2026.10.0'], local: PROD_LOCAL, setup: fakeRemote, env: { MANIFEST_EXISTS: `${GHCR}:`, REVISION: 'c'.repeat(40) } });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /was built from commit c+.*git checkout v2026\.10\.0/);
  assert.deepEqual(sshCalls(r), [], r.trace);
});

for (const args of [[], ['-i']]) {
  test(`make ${args.join(' ')} prod-deploy of an unpublished VERSION sends nothing to the node`.replace('  ', ' '), () => {
    const r = release({ target: 'prod-deploy', args, local: PROD_LOCAL, setup: fakeRemote });
    assert.notEqual(r.status, 0, r.out);
    assert.deepEqual(r.calls.filter((c) => c.startsWith('ssh')), [], r.trace);
  });
}
