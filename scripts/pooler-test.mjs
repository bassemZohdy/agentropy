#!/usr/bin/env node
// The PostgreSQL server suite through a connection pooler in transaction mode (TASK-114). It starts PgBouncer in front
// of the server of AGENTROPY_PG_URL, runs the suite against the pooler and stops it again. The pooler has fewer
// connections to the server than the suite opens, so the statements of one client do move between connections: what the
// adapter leaves on a connection outside a transaction (FIX-096) shows here and not without a pooler.
//
//   AGENTROPY_PG_URL=postgres://postgres:pw@127.0.0.1:5432/agentropy node scripts/pooler-test.mjs [vitest arguments]
//
// Needs `pgbouncer` in the PATH (Debian and Ubuntu: apt-get install pgbouncer), which refuses to run as root.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { URL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
/** Fewer than the 8 connections of one store in the suite; its cases hold up to 3 of them open at the same time. */
const SERVER_CONNECTIONS = 4;

const stop = (message) => {
  console.error(message);
  process.exit(1);
};
if (!process.env.AGENTROPY_PG_URL)
  stop('Set AGENTROPY_PG_URL to the PostgreSQL server behind the pooler.');
const server = new URL(process.env.AGENTROPY_PG_URL);
const version = spawnSync('pgbouncer', ['--version'], { encoding: 'utf8' });
if (version.status !== 0)
  stop('pgbouncer is not installed (apt-get install pgbouncer).');
console.log(version.stdout.split('\n')[0]);

const answers = (host, port) =>
  new Promise((done) => {
    const socket = connect({ host, port, timeout: 5_000 }, () => done(true));
    for (const event of ['error', 'timeout'])
      socket.once(event, () => done(false));
    socket
      .once('connect', () => socket.end())
      .once('timeout', () => socket.destroy());
  });
if (!(await answers(server.hostname, Number(server.port || 5432))))
  stop(`No server answers at ${server.host}.`); // PgBouncer would make every test wait for it

const port = await new Promise((done, fail) => {
  const probe = createServer().once('error', fail);
  probe.listen(0, '127.0.0.1', () => {
    const free = probe.address().port;
    probe.close(() => done(free));
  });
});
const dir = mkdtempSync(join(tmpdir(), 'agentropy-pooler-'));
process.once('exit', () => rmSync(dir, { recursive: true, force: true }));

const quoted = (value) =>
  `'${decodeURIComponent(value).replaceAll("'", "''")}'`;
const config = join(dir, 'pgbouncer.ini');
writeFileSync(
  config,
  `[databases]
* = host=${quoted(server.hostname)} port=${server.port || 5432} user=${quoted(server.username)} password=${quoted(server.password)}

[pgbouncer]
listen_addr = 127.0.0.1
listen_port = ${port}
unix_socket_dir =
auth_type = any
pool_mode = transaction
default_pool_size = ${SERVER_CONNECTIONS}
max_client_conn = 200
`,
  { mode: 0o600 },
);
const pooler = spawn('pgbouncer', ['--quiet', config], { stdio: 'inherit' });
let ended = false;
pooler.once('exit', () => (ended = true));
process.once('exit', () => pooler.kill());
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => process.exit(1));

for (let i = 0; !(await answers('127.0.0.1', port)); i++) {
  if (ended || i === 50) stop('PgBouncer did not start.');
  await sleep(100);
}

const url = new URL(server);
url.hostname = '127.0.0.1';
url.port = String(port);
const args = process.argv.slice(2);
const suite = spawn(
  process.execPath,
  [
    join(root, 'node_modules/vitest/vitest.mjs'),
    'run',
    ...(args.length
      ? args
      : ['packages/store-postgres/test/postgres-server.test.ts']),
  ],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, AGENTROPY_PG_URL: url.href },
  },
);
suite.once('exit', (code) => {
  if (ended) stop('PgBouncer ended during the suite.');
  process.exit(code ?? 1);
});
