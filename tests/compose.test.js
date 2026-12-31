// Locks the compose healthcheck to an IPv4 loopback address.
//
// nginx in the image listens on IPv4 only (`listen 8080;` in docker/nginx.conf), and busybox wget
// resolves `localhost` to ::1 first, so a healthcheck aimed at localhost is refused and the container
// reports unhealthy while serving fine. That happened in prod; nothing at runtime says why.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const compose = readFileSync(join(root, 'compose.yml'), 'utf8');
const nginxConf = readFileSync(join(root, 'docker/nginx.conf'), 'utf8');
const nginxMain = readFileSync(join(root, 'docker/nginx-main.conf'), 'utf8');

test('compose healthcheck targets 127.0.0.1, not localhost', () => {
  const line = compose.split('\n').find((l) => /^\s*test:\s*\[/.test(l));
  assert.ok(line, 'compose.yml has no healthcheck test line');
  assert.match(line, /http:\/\/127\.0\.0\.1:8080\//);
  assert.doesNotMatch(line, /localhost/);
});

test('nginx still listens IPv4-only, so the 127.0.0.1 healthcheck still applies', () => {
  // If nginx gains an IPv6 listener this test should be revisited along with the healthcheck.
  assert.doesNotMatch(nginxConf, /listen\s+\[::\]/);
});

test('the container answers as `luxmark` on the edge network the environment names', () => {
  // Prod: the OVH edge (nginx-ovh conf.d/luxmark.luxardolabs.com.conf) proxies to http://luxmark:8080
  // on the shared `luxardolabs` network, so the default network is that one and the container carries
  // the alias. Dev: .env.dev names `dev-edge` and the address infra pinned, which the dev edge routes to.
  assert.match(compose, /^\s+container_name:\s*luxmark-web\s*$/m);
  assert.match(compose, /^\s+networks:\n\s+edge:\n\s+aliases:\n\s+- luxmark\n\s+ipv4_address: \$\{EDGE_IPV4:-\}\s*$/m);
  assert.match(compose, /^networks:\n\s+edge:\n\s+name: \$\{EDGE_NETWORK:-luxardolabs\}\n\s+external: true\s*$/m);
});

test('compose.yml publishes no host port: every edge reaches the container over its network', () => {
  // A host publish lets anything on the node reach nginx around the edge (no TLS, no edge headers),
  // and on the shared dev host two stacks cannot hold one port. Self-hosting publishes with docker run.
  assert.doesNotMatch(compose, /^\s+ports:/m);
});

// The served and deployed configuration is held to exact text: tests/golden/<file>.live holds every
// line of the file that is not blank or a whole-line comment, in order, byte for byte. Nothing is
// parsed, so no shape of config can satisfy the test while differing from what was reviewed; a line
// commented out, added, moved or reworded fails it. Changing the configuration on purpose means
// changing its golden in the same commit.
//
// What the goldens hold, and why each line matters:
// - nginx.conf: the six security headers at server level, inherited by every location (a location's
//   own add_header drops them unless it also declares `add_header_inherit merge;`); `.md` typed
//   through `types`/`default_type` (one Content-Type); `/health` and `/version.json` serving the build's
//   version uncached; and the default server that refuses every Host outside SERVER_NAMES, except the
//   container's own healthcheck.
// - nginx-main.conf: logs to /dev/stdout and /dev/stderr, where compose's capped json-file driver
//   holds them (a file under /tmp sits in the tmpfs, inside the memory limit and outside the cap).
// - compose.yml: the fleet nginx healthcheck on /health (repo.compose_healthcheck_canonical) and the
//   shared capped `x-logging` block on the service (repo.compose_logs_bounded).

const live = (text) => text.split('\n').filter((l) => !/^\s*(#.*)?$/.test(l)).join('\n');
const golden = (name) => readFileSync(join(root, 'tests/golden', name), 'utf8').replace(/\n$/, '');

for (const [file, text] of [['docker/nginx.conf', nginxConf], ['docker/nginx-main.conf', nginxMain], ['compose.yml', compose]]) {
  test(`${file} matches its reviewed golden, line for line`, () => {
    const name = `${file.split('/').pop()}.live`;
    assert.equal(live(text), golden(name), `${file} changed: review the change, then update tests/golden/${name}`);
  });
}

// `docker compose` run without `-f` (the emitted dev deploy, `make test-compose`) also merges
// compose.override.yml and reads docker-compose.yml, so a second compose file at the root would change
// the deployed stack beside its golden. compose.yml is the only one.
const extraComposeFiles = (names) => names.filter((n) => /^(docker-)?compose\b.*\.ya?ml$/i.test(n) && n !== 'compose.yml');

test('nginx refuses every Host the environment does not name', () => {
  const servers = live(nginxConf).split(/^server \{$/m).slice(1);
  assert.equal(servers.length, 2);
  const [site, other] = servers;
  // The names come from SERVER_NAMES alone: a name written here would be served on every install.
  assert.deepEqual([...site.matchAll(/^\s*server_name (.*);$/gm)].map((m) => m[1]), ['${SERVER_NAMES}']);
  assert.match(site, /^ {4}listen 8080;$/m);
  assert.match(other, /^ {4}listen 8080 default_server;$/m);
  assert.match(other, /^ {4}location \/ \{ return 400 "Invalid host header"; \}$/m);
  assert.doesNotMatch(other, /root|alias|try_files|proxy_pass/, 'the refusing server serves a file');
  assert.match(compose, /^\s+SERVER_NAMES: \$\{SERVER_NAMES:\?[^}]+\}$/m, 'compose starts without SERVER_NAMES');
});

test('the entry point can write the site config on a read-only filesystem', () => {
  // Without a mode, docker's tmpfs there belongs to root, nginx renders no site and serves nothing.
  assert.match(live(compose), /^ {6}- \/etc\/nginx\/conf\.d:mode=1777( |$)/m);
  // Both servers need writable temp paths, or nginx does not start.
  assert.match(live(nginxMain), /^ {4}server_names_hash_bucket_size 512;$/m, 'nginx does not start on a long hostname');
  assert.match(readFileSync(join(root, 'Dockerfile'), 'utf8'), /chmod 1777 \/etc\/nginx\/conf\.d/, 'another --user serves nothing');
  assert.match(live(nginxMain), /^ {4}client_body_temp_path \/tmp\/client_temp;$/m);
});

test('every way to run the image in the docs names the hosts it serves', () => {
  for (const file of ['README.md', 'docs/DOCKER.md', 'CONTRIBUTING.md', 'Makefile']) {
    const text = readFileSync(join(root, file), 'utf8').replace(/\\\n/g, ' ');
    const runs = text.split('\n').filter((l) => /docker run\b.*-p \S*8080:8080/.test(l));
    assert.ok(runs.length > 0, `${file} runs the image nowhere`);
    assert.deepEqual(runs.filter((l) => !/-e SERVER_NAMES=\S/.test(l)), [], `${file} starts a container that refuses every request`);
  }
});

test('nginx builds no redirect from the request Host header', () => {
  assert.match(live(nginxConf), /^ {4}absolute_redirect off;$/m);
});

test('compose.yml is the only compose file at the repo root', () => {
  assert.deepEqual(extraComposeFiles(readdirSync(root)), []);
  for (const name of ['compose.override.yml', 'compose.override.yaml', 'docker-compose.yml', 'docker-compose.override.yml', 'compose.dev.yml']) {
    assert.deepEqual(extraComposeFiles(['compose.yml', name]), [name], `${name} goes unnoticed`);
  }
});

test('the golden comparison fails on every shape a reviewer could miss', () => {
  const same = (a, b) => live(a) === live(b);
  assert.equal(same(nginxConf, nginxConf), true);
  const breaks = {
    'directive commented out': nginxConf.replace(/^(\s*)absolute_redirect off;/m, '$1# absolute_redirect off;'),
    'directive added on the same line': nginxConf.replace('charset utf-8;\n    }', 'charset utf-8; add_header Cache-Control "no-cache";\n    }'),
    'quoted regex location added': nginxConf.replace('    location / {', '    location ~* "^/js/.+\\.[0-9a-f]{8}\\.js$" { add_header Cache-Control "immutable"; }\n    location / {'),
    'log file added in the site config': nginxConf.replace('    gzip on;', '    access_log /tmp/access.log;\n    gzip on;'),
    'indentation changed': compose.replace('    logging: *logging', '      logging: *logging'),
    'trailing whitespace': nginxConf.replace('listen 8080;', 'listen 8080; '),
  };
  for (const [what, broken] of Object.entries(breaks)) {
    const original = what === 'indentation changed' ? compose : nginxConf;
    assert.notEqual(broken, original, `${what}: mutation did not apply`);
    assert.equal(same(original, broken), false, `${what} passes the golden comparison`);
  }
  assert.equal(same(nginxConf, nginxConf.replace('    # Version endpoint', '    # Version endpoint, reworded')), true, 'a comment edit is not a config change');
});

test('nginx blocks hidden files before any other regex location can serve one', () => {
  const regexes = [...nginxConf.matchAll(/^\s*location\s+~\*?\s+(\S+)/gm)].map((m) => m[1]);
  assert.equal(regexes[0], '/\\.', 'nginx takes the first regex location that matches');
});

test('a missing file is a 404, and every file is checked for a new version on each visit', () => {
  assert.match(live(nginxConf), /location \/ \{\n\s*try_files \$uri \$uri\/ =404;\n/);
  assert.match(live(nginxConf), /^ {4}add_header Cache-Control "no-cache" always;$/m);
});

test('the version the self-hosting docs tell people to run is the current release', () => {
  const VERSION = readFileSync(join(root, 'VERSION'), 'utf8').trim();
  for (const file of ['README.md', 'docs/DOCKER.md', '.env.example']) {
    const named = [...readFileSync(join(root, file), 'utf8').matchAll(/(?:luxardolabs\/luxmark:|TAG=|git checkout v)(\d{4}\.\d{2}\.\d+)/g)].map((m) => m[1]);
    assert.ok(named.length > 0, `${file} names no version to run`);
    assert.deepEqual(named.filter((v) => v !== VERSION), [], `${file} names a version other than ${VERSION}: update it with the release`);
  }
});
