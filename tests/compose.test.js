// Locks the compose healthcheck to an IPv4 loopback address.
//
// nginx in the image listens on IPv4 only (`listen 8080;` in docker/nginx.conf), and busybox wget
// resolves `localhost` to ::1 first, so a healthcheck aimed at localhost is refused and the container
// reports unhealthy while serving fine. That happened in prod; nothing at runtime says why.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

// The checks below read the live configuration only: comments are dropped first, so a block or a line
// commented out never satisfies them. Each check is a predicate, run on the real file and on broken
// copies of it, so a check that cannot fail is caught here too.

const liveNginx = (conf) => conf.replace(/#[^\n]*/g, '');
const liveYaml = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

// Every block under `services:` by name, read line by line: a service is a two-space-indented key,
// its body every deeper line after it, and the section ends at the next top-level key.
function composeServices(text) {
  const lines = liveYaml(text).split('\n');
  const start = lines.findIndex((l) => /^services:\s*$/.test(l));
  const services = new Map();
  if (start < 0) return services;
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    // A key with nothing after it but an anchor (`&worker`) or a comment opens a service.
    const name = line.match(/^ {2}([^\s:#][^:#]*):(?:\s+&\S+)?\s*(?:#.*)?$/);
    if (name) {
      current = name[1];
      services.set(current, '');
    } else if (current && /^ {3,}\S/.test(line)) {
      services.set(current, `${services.get(current)}${line}\n`);
    }
  }
  return services;
}

// Every `location <match> { … }` in the live config as {match, body}, the body read by brace depth so
// a nested block (`types { }`, `limit_except GET { }`) never ends it early.
function nginxLocations(conf) {
  const live = liveNginx(conf);
  const locations = [];
  for (const m of live.matchAll(/^\s*location\s+([^{]*?)\s*\{/gm)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < live.length && depth > 0; i += 1) {
      if (live[i] === '{') depth += 1;
      else if (live[i] === '}') depth -= 1;
    }
    locations.push({ match: m[1], body: live.slice(start, i - 1) });
  }
  return locations;
}

function healthRouteOk(conf) {
  const health = nginxLocations(conf).find((l) => l.match === '= /health');
  if (!health) return false;
  return /^\s*try_files \/index\.html =503;\s*$/m.test(health.body)
    && /^\s*access_log off;\s*$/m.test(health.body)
    && !/^\s*return\b/m.test(health.body);
}

function healthcheckOk(text) {
  const body = composeServices(text).get('luxmark') ?? '';
  return /^ {6}test: \["CMD", "wget", "-q", "--spider", "http:\/\/127\.0\.0\.1:8080\/health"\]\s*$/m.test(body)
    && !/^\s+disable:\s*true\s*$/m.test(body);
}

function logsCappedOk(text) {
  const live = liveYaml(text);
  if (!/^x-logging: &logging\n {2}driver: json-file\n {2}options:\n {4}max-size: "10m"\n {4}max-file: "5"\s*$/m.test(live)) return false;
  const services = composeServices(text);
  return services.size > 0 && [...services.values()].every((body) => /^ {4}logging: \*logging\s*$/m.test(body));
}

// A location that declares its own add_header drops every server-level one unless it also declares
// `add_header_inherit merge;`, so a location adds headers only alongside that line.
function locationsInheritHeadersOk(conf) {
  const locations = nginxLocations(conf);
  return locations.length > 0 && locations.every(({ body }) => !/^\s*add_header\s/m.test(body) || /^\s*add_header_inherit merge;\s*$/m.test(body));
}

test('nginx writes its logs to the container\'s stdout and stderr, where the capped json-file driver holds them', () => {
  // A log file under /tmp lands in the tmpfs, outside the log cap and inside the container's memory.
  const live = liveNginx(nginxMain);
  const logsOk = (text) => {
    const l = liveNginx(text);
    return /^\s*error_log \/dev\/stderr\b[^;]*;/m.test(l) && /^\s*access_log \/dev\/stdout\b[^;]*;/m.test(l)
      && ![...l.matchAll(/^\s*(?:access_log|error_log)\s+(\S+)/gm)].some((m) => !['/dev/stdout', '/dev/stderr', 'off;'].includes(m[1]));
  };
  assert.ok(live.length > 0);
  assert.equal(logsOk(nginxMain), true);
  assert.equal(logsOk(nginxMain.replace('access_log /dev/stdout', 'access_log /tmp/access.log')), false, 'access log to a file');
  assert.equal(logsOk(nginxMain.replace(/^(\s*)error_log \/dev\/stderr/m, '$1error_log /tmp/error.log')), false, 'error log to a file');
});

test('the healthcheck is the nginx runtime\'s one probe, aimed at /health, and is not disabled', () => {
  // The fleet's static-web probe (repo.compose_healthcheck_canonical). Port 8080 is this image's.
  assert.equal(healthcheckOk(compose), true);
  assert.equal(healthcheckOk(compose.replace('8080/health', '8080/')), false, 'probe aimed at /');
  assert.equal(healthcheckOk(compose.replace('    healthcheck:\n', '    healthcheck:\n      disable: true\n')), false, 'healthcheck disabled');
  assert.equal(healthcheckOk(compose.replace(/^( {6}test: \[)/m, '      # test: ["NONE"]\n      #$1')), false, 'probe commented out');
});

test('nginx answers /health from the served app: 200 while index.html is there, 503 when it is not', () => {
  // try_files reads the document root, so a container whose app files are missing reports unhealthy
  // instead of answering 200 from config alone.
  assert.equal(healthRouteOk(nginxConf), true);
  const commentedOut = nginxConf.replace(/^( {4}location = \/health \{[\s\S]*?\n {4}\})/m, (all) => all.replace(/^/gm, '# '));
  assert.notEqual(commentedOut, nginxConf);
  assert.equal(healthRouteOk(commentedOut), false, 'block commented out');
  assert.equal(healthRouteOk(nginxConf.replace('location = /health', 'location /health')), false, 'prefix match');
  assert.equal(healthRouteOk(nginxConf.replace('try_files /index.html =503;', 'return 200 "ok\\n";')), false, 'answers from config alone');
  assert.equal(healthRouteOk(nginxConf.replace('try_files /index.html =503;', '# try_files /index.html =503;\n        return 503;')), false, 'try_files only in a comment');
});

test('every compose service caps its json-file logs (repo.compose_logs_bounded)', () => {
  // Docker's default json-file driver never rotates without max-size, so an error storm fills the node's disk.
  assert.deepEqual([...composeServices(compose).keys()], ['luxmark']);
  assert.equal(logsCappedOk(compose), true);
  const withService = (svc) => compose.replace(/\nnetworks:\n/, `\n${svc}\nnetworks:\n`);
  assert.equal(logsCappedOk(compose.replace('    logging: *logging\n', '')), false, 'logging removed');
  assert.equal(logsCappedOk(withService('# Background worker\n  worker:\n    image: busybox:1.36\n')), false, 'service after a column-0 comment');
  assert.equal(logsCappedOk(withService('  luxmark.worker:\n    image: busybox:1.36\n')), false, 'service name with a dot');
  assert.equal(logsCappedOk(withService('  worker:  # background jobs\n    image: busybox:1.36\n')), false, 'service key with an inline comment');
  assert.equal(logsCappedOk(withService('  worker: &worker\n    image: busybox:1.36\n')), false, 'service key with an anchor');
  assert.equal(logsCappedOk(compose.replace('    logging: *logging\n', '    # logging: *logging\n')), false, 'logging commented out');
});

test('every nginx location keeps the server-level security headers', () => {
  assert.equal(locationsInheritHeadersOk(nginxConf), true);
  const withOwnHeader = nginxConf.replace('location = /health {', 'location = /health {\n        add_header Cache-Control "no-store";');
  assert.equal(locationsInheritHeadersOk(withOwnHeader), false, 'a location with its own add_header');
  assert.equal(locationsInheritHeadersOk(nginxConf.replace(/^(\s*)add_header_inherit merge;/m, '$1# add_header_inherit merge;')), false, 'merge commented out');
  const afterNested = nginxConf.replace(/^(\s*)charset utf-8;\n(\s*\}\s*\n\s*# Liveness)/m, '$1charset utf-8;\n$1add_header Cache-Control "no-cache";\n$2');
  assert.notEqual(afterNested, nginxConf, 'no .md location to add a header to');
  assert.equal(locationsInheritHeadersOk(afterNested), false, 'add_header after a nested types { } block');
  assert.equal(healthRouteOk(nginxConf.replace('try_files /index.html =503;', 'try_files /index.html =503;\n        limit_except GET { deny all; }\n        return 200;')), false, 'return after a nested block');
  assert.doesNotMatch(liveNginx(nginxConf), /add_header\s+Content-Type\b/, 'Content-Type comes from the MIME type, never a second header');
  assert.match(liveNginx(nginxConf), /^\s*add_header Content-Security-Policy /m, 'the server block sends the CSP');
});
