// Locks the prod deploy (`make prod-sync` / `prod-deploy`), the emitted prod-deploy block as this Makefile
// sets it, against fakes of ssh, docker and curl.
//
// The node trusts only the jump host's key, so every remote step crosses two ssh hops, and each hop's
// shell would re-parse a command line. So nothing but `sh -s` is on the ssh command line, and the work
// is a script on stdin. prod-deploy refuses a version that is not on GHCR or was built from another
// commit, sends compose.yml and .env.prod, and fails unless the live /health reports the version.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = readFileSync(join(root, 'VERSION'), 'utf8').trim();

// ssh: logs its argv, saves each stdin script, then RUNS it here: the sandbox node is PROD_DIR on this machine. docker: `manifest inspect` per PUBLISHED.
// REVISION: the commit the published images were built from (default: HEAD).
// curl: serves /health reporting LIVE, as the image build writes it.
const FAKES = {
  ssh: `#!/bin/sh
n=$(ls "$LOGDIR" | grep -c '^stdin') ; echo "ssh $*" >> "$LOGDIR/calls"
cat > "$LOGDIR/stdin.$n"
sh "$LOGDIR/stdin.$n"
`,
  docker: `#!/bin/sh
echo "docker $*" >> "$LOGDIR/calls"
case "$1 $2" in "manifest inspect") [ "$PUBLISHED" = yes ] && { echo '{}'; exit 0; }; echo 'no such manifest' >&2; exit 1 ;; esac
case "$*" in
  *imagetools*Manifest.MediaType*image.revision*) r=\${REVISION:-$(git rev-parse HEAD)}; echo "+ + $r $r "; exit 0 ;;
  *imagetools*Manifest.MediaType*) echo 'application/vnd.oci.image.index.v1+json'; exit 0 ;;
  *imagetools*image.revision*) r=\${REVISION:-$(git rev-parse HEAD)}; echo "$r $r "; exit 0 ;;
esac
# compose resolves the stack from the env file it is given (else .env): one service, its image and tag.
if [ "$1" = compose ]; then
  f=.env; prev=; for a in "$@"; do [ "$prev" = --env-file ] && f=$a; prev=$a; done
  img=$(sed -n 's/^LUXMARK_IMAGE=//p' "$f" 2>/dev/null); img=\${img:-ghcr.io/luxardolabs/luxmark}:$(sed -n 's/^TAG=//p' "$f" 2>/dev/null)
  case "$*" in
    *"config --images"*) echo "$img" ;;
    *" config"*) printf 'name: luxmark\\nservices:\\n  luxmark:\\n    image: %s\\n' "$img" ;;
  esac; exit 0
fi
exit 0
`,
  curl: `#!/bin/sh
echo "curl $*" >> "$LOGDIR/calls"
[ -n "$CURLFAIL" ] && { echo 'curl: (7) Failed to connect' >&2; exit 7; }
prev=; for a in "$@"; do [ "$prev" = -o ] && out=$a; prev=$a; done
printf '{\\n  "app": "luxmark",\\n  "version": "%s",\\n  "commit": "abc1234"\\n}\\n' "$LIVE" > "$out"; printf 200
`,
};

// prodDirText: how Makefile.local spells PROD_DIR, given the sandbox node's path. envProd: .env.prod
// (null: there is none).
function run(target, { published = 'yes', live = VERSION, curlFail = '', local = true, node = () => {}, args = [], fakes = {}, envProd = 'TAG=0\n', revision = '', prodDirText = (p) => p } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'luxmark-deploy-'));
  const dir = join(parent, 'repo');
  const prodDir = join(parent, 'node');
  const bin = join(parent, 'bin');
  const logs = join(parent, 'logs');
  for (const d of [dir, prodDir, bin, logs]) mkdirSync(d);
  node(prodDir);
  for (const f of ['Makefile', 'compose.yml', 'VERSION', '.luxarch.toml']) copyFileSync(join(root, f), join(dir, f));
  writeFileSync(join(dir, '.gitignore'), 'Makefile.local\n.env.prod\n');
  // The release's own checkout: HEAD is the tag, so the gate `make release` ran is not run again.
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'sandbox');
  git('tag', '-a', `v${VERSION}`, '-m', 'v');
  if (envProd !== null) writeFileSync(join(dir, '.env.prod'), envProd);
  if (local) {
    writeFileSync(join(dir, 'Makefile.local'), 'LUX_REGISTRY := reg.test\nPROD_JUMP := jump.test\nPROD_NODE := 10.0.0.9\nPROD_DIR := ' + prodDirText(prodDir) + '\n');
  }
  for (const [name, body] of Object.entries({ ...FAKES, ...fakes })) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const r = spawnSync('make', ['--no-print-directory', target, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOGDIR: logs, PUBLISHED: published, LIVE: live, CURLFAIL: curlFail, REVISION: revision },
  });
  const files = readdirSync(logs);
  const calls = files.includes('calls') ? readFileSync(join(logs, 'calls'), 'utf8').split('\n').filter(Boolean) : [];
  return { dir, prodDir, status: r.status, out: r.stdout + r.stderr, calls, trace: calls.join('\n') };
}

const sshCalls = (calls) => calls.filter((c) => c.startsWith('ssh '));

test('every remote step goes over ssh as `sh -s` with the work on stdin, never on the command line', () => {
  const r = run('prod-deploy');
  assert.equal(r.status, 0, r.out);
  const ssh = sshCalls(r.calls);
  assert.ok(ssh.length >= 2, r.trace);
  for (const c of ssh) {
    assert.equal(c, 'ssh -o BatchMode=yes -- jump.test ssh -o BatchMode=yes -- root@10.0.0.9 sh -s', `remote command text on the ssh line:\n${c}`);
  }
});

test('prod-sync delivers compose.yml and .env.prod (as .env) byte for byte', () => {
  const r = run('prod-sync');
  assert.equal(r.status, 0, r.out);
  assert.equal(readFileSync(join(r.prodDir, 'compose.yml'), 'utf8'), readFileSync(join(root, 'compose.yml'), 'utf8'));
  assert.equal(readFileSync(join(r.prodDir, '.env'), 'utf8'), 'TAG=0\n');
});

test('a failed write on the node fails prod-sync and leaves the node compose.yml untouched', () => {
  const r = run('prod-sync', {
    node: (d) => { writeFileSync(join(d, 'compose.yml'), 'OLD\n'); spawnSync('mkdir', ['-p', join(d, 'compose.yml.new')]); },
  });
  assert.notEqual(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /synced compose\.yml/);
  assert.equal(readFileSync(join(r.prodDir, 'compose.yml'), 'utf8'), 'OLD\n');
});

test('an empty local encoding is refused, never shipped as an empty compose.yml', () => {
  const r = run('prod-sync', {
    node: (d) => writeFileSync(join(d, 'compose.yml'), 'OLD\n'),
    fakes: { base64: '#!/bin/sh\nexit 0\n' },
  });
  assert.notEqual(r.status, 0, r.out);
  assert.equal(readFileSync(join(r.prodDir, 'compose.yml'), 'utf8'), 'OLD\n');
});

test('a stray compose.yaml is renamed aside, and an earlier backup is never overwritten', () => {
  const r = run('prod-sync', {
    node: (d) => { writeFileSync(join(d, 'compose.yaml'), 'SECOND\n'); writeFileSync(join(d, 'compose.yaml.pre-compose-yml'), 'FIRST\n'); },
  });
  assert.equal(r.status, 0, r.out);
  const kept = readdirSync(r.prodDir).filter((f) => f.startsWith('compose.yaml')).map((f) => readFileSync(join(r.prodDir, f), 'utf8')).sort();
  assert.deepEqual(kept, ['FIRST\n', 'SECOND\n']);
  assert.ok(!readdirSync(r.prodDir).includes('compose.yaml'), 'compose.yaml must be moved aside');
});

test('prod-deploy sends .env.prod pinned to TAG=VERSION as the node .env, and recreates through compose.yml', () => {
  const r = run('prod-deploy', { envProd: 'TAG=1.0.5\nEDGE_NETWORK=edge-x\n', node: (d) => writeFileSync(join(d, '.env'), 'TAG=1.0.5\n') });
  assert.equal(r.status, 0, r.out);
  assert.equal(readFileSync(join(r.prodDir, '.env'), 'utf8'), `TAG=${VERSION}\nEDGE_NETWORK=edge-x\n`);
  assert.ok(r.calls.includes('docker compose -f compose.yml pull'), r.trace);
  assert.ok(r.calls.some((c) => /^docker compose -f compose\.yml up -d --wait --wait-timeout \d+$/.test(c)), r.trace);
  assert.ok(r.calls.some((c) => c.startsWith('curl ') && c.endsWith(' https://luxmark.luxardolabs.com/health')), r.trace);
  assert.match(r.out, /PASS  https:\/\/luxmark\.luxardolabs\.com\/health serves version /);
});

test('prod-deploy checks the public GHCR copy, the image prod pulls', () => {
  const r = run('prod-deploy');
  assert.ok(r.calls.includes(`docker manifest inspect ghcr.io/luxardolabs/luxmark:${VERSION}`), r.trace);
});

test('prod-deploy refuses an env file that runs another image, before touching the node', () => {
  const r = run('prod-deploy', { envProd: 'TAG=0\nLUXMARK_IMAGE=reg.example/luxmark\n' });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /compose runs no image of ghcr\.io\/luxardolabs\/luxmark/);
  assert.equal(sshCalls(r.calls).length, 0, r.trace);
});

test('prod-deploy refuses without .env.prod, before touching the node', () => {
  const r = run('prod-deploy', { envProd: null });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /\.env\.prod.* is missing/);
  assert.equal(sshCalls(r.calls).length, 0, r.trace);
});

test('prod-deploy refuses a VERSION that is not published, before touching the node', () => {
  const r = run('prod-deploy', { published: 'no' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /is not published/);
  assert.equal(sshCalls(r.calls).length, 0, `a refused deploy must not touch the node at all:\n${r.trace}`);
});

test('prod-deploy fails when the live site does not report VERSION afterwards', () => {
  const r = run('prod-deploy', { live: '1.0.5' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /DEPLOY NOT LIVE/);
});

test('prod-deploy says DEPLOY NOT LIVE when the live site cannot be reached afterwards', () => {
  const r = run('prod-deploy', { curlFail: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /DEPLOY NOT LIVE: .* answered 000/);
});

test('an image built from another commit is refused before the node is touched: a rollback runs from its own tag', () => {
  const r = run('prod-deploy', { args: ['VERSION=2026.10.0'], revision: 'c'.repeat(40) });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /was built from commit c+.*git checkout v2026\.10\.0/);
  assert.equal(sshCalls(r.calls).length, 0, r.trace);
});

for (const [what, text] of [
  ['starting with ~', () => '~/luxmark'],
  ['that is relative', () => 'luxmark'],
  ['with a space', (p) => `${p} two`],
  ['with spaces and a comment after it', (p) => `${p}   # the node's checkout`],
]) {
  test(`a PROD_DIR ${what} is refused before the node is touched`, () => {
    for (const target of ['prod-sync', 'prod-deploy']) {
      const r = run(target, { prodDirText: text });
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.out, /PROD_DIR (must be an absolute path|is not a plain path)/);
      assert.equal(sshCalls(r.calls).length, 0, r.trace);
    }
  });
}

test('the prod targets refuse to run without the node topology in Makefile.local', () => {
  const r = run('prod-deploy', { local: false });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /PROD_NODE is unset/);
  assert.equal(sshCalls(r.calls).length, 0, r.trace);
});
