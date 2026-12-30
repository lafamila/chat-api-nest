import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/deploy-prod.sh');
const PASSWORD = 'deployment-check-p4ss-H7c9';
const MOCK = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const cmd = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const mode = process.env.CHAT_TEST_MODE;
const state = JSON.parse(fs.readFileSync(process.env.CHAT_TEST_STATE, 'utf8'));
fs.appendFileSync(process.env.CHAT_TEST_TRACE, JSON.stringify({cmd,args})+'\n');
const save = () => fs.writeFileSync(process.env.CHAT_TEST_STATE, JSON.stringify(state));
const output = x => process.stdout.write(String(x)+'\n');
if (cmd === 'git') {
  const op=args[2];
  if(op==='rev-parse') output(path.join(process.env.CHAT_TEST_REPO,'.git/chat-deploy.lock'));
  else if(op==='symbolic-ref') output(mode==='branch'?'work-in-progress':'main');
  else if(op==='status') {if(mode==='dirty') output(' M src/main.ts');}
  else if(op==='remote') output(mode==='origin'?'https://unexpected.invalid/other.git':'https://github.com/lafamila/chat-api-nest.git');
  else if(op==='pull') {
    if(mode==='pull') process.exit(1);
    if(mode==='self-update') {
      const file=process.env.CHAT_TEST_RUNNING_SCRIPT;
      fs.writeFileSync(file,'#!/usr/bin/env bash\n'+'\n'.repeat(fs.statSync(file).size+2048)+'exit 77\n');
    }
  }
  else if(op==='archive') output('tracked HEAD archive');
  else if(op!=='cat-file') process.exit(90);
} else if(cmd==='curl') {
  output(mode==='wrong-health'?JSON.stringify({ok:true,service:'unrelated'}):JSON.stringify({ok:true,service:'chat-api-nest'}));
} else if(cmd==='docker') {
  const op=args[0];
  if(op==='info'||op==='network') process.exit(0);
  if(op==='build') {fs.readFileSync(0);if(mode==='build')process.exit(1);}
  else if(op==='run') {
    const env={NODE_ENV:'production',HOST:'0.0.0.0',PORT:'3044',
      DATABASE_URL:'postgres://chat_app:'+process.env.CHAT_TEST_PASSWORD+'@teddy-postgres:5432/teddy_chat',
      REDIS_URL:'redis://teddy-redis:6379/0',REDIS_PREFIX:'chat:prod',
      AUTH_ISSUER_URL:'https://auth.lafamila.xyz',AUTH_API_BASE_URL:'https://auth.lafamila.xyz',
      AUTH_JWKS_URL:'http://auth-api-nest:3032/oauth/jwks',
      AUTH_SERVICE_KEY:'chat',AUTH_SERVICE_KEY_ID:'directory-fixture',AUTH_SERVICE_SECRET:'a'.repeat(32),
      CHAT_PUBLIC_URL:'https://chat.lafamila.xyz',CHAT_OIDC_CLIENT_ID:'chat-web',
      CHAT_OIDC_CLIENT_SECRET:'b'.repeat(32),CHAT_WEB_ENCRYPTION_KEY:'ab12'.repeat(16),
      CHAT_SERVICE_WEBHOOK_SECRET:'c'.repeat(32),CHAT_ALLOWED_ORIGINS:''};
    if(mode==='env')env.DATABASE_URL='postgres://chat_app:'+process.env.CHAT_TEST_PASSWORD+'@localhost:5432/teddy_chat';
    const child=spawnSync(process.execPath,[process.env.CHAT_TEST_VALIDATOR],{env,stdio:'inherit'});
    process.exit(child.status??1);
  } else if(op==='ps') {
    const value=args.find(x=>x.startsWith('name='));
    const match=new RegExp(value.slice(5));
    for(const [id,c]of Object.entries(state.containers))if(match.test('/'+c.name))output(id);
  } else if(op==='inspect') {
    const c=state.containers[args.at(-1)];if(!c)process.exit(1);
    if(args[2].includes('Labels'))output(c.owner);
    else if(args[2].includes('Image'))output(c.image);
    else if(args[2].includes('Running'))output(mode==='exited'&&args.at(-1)==='new'?false:c.running);
    else if(args[2].includes('Name'))output('/'+c.name);
    else process.exit(90);
  } else if(op==='create') {
    if(mode==='create')process.exit(1);
    state.containers.new={name:args[args.indexOf('--name')+1],owner:'chat',image:'chat-api-nest:latest',running:false};save();output('new');
  } else if(op==='stop') {
    state.containers[args[1]].running=false;save();
  } else if(op==='rename') {
    if(mode==='rename'&&args[1]==='new')process.exit(1);
    state.containers[args[1]].name=args[2];save();
  } else if(op==='start') {
    if(mode==='start'&&args[1]==='new')process.exit(1);
    state.containers[args[1]].running=true;save();output(args[1]);
  } else if(op==='rm') {
    delete state.containers[args.at(-1)];save();
  } else if(op==='exec') {
    const child=spawnSync(process.execPath,['-e',args.at(-1)],{stdio:'inherit'});process.exit(child.status??1);
  } else process.exit(90);
} else process.exit(90);
`;

function fixture(t, options = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'chat-deploy-test-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'nas root');
  const repo = path.join(root, 'chat-api-nest');
  const bin = path.join(tmp, 'bin');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(path.join(repo, 'Dockerfile'), 'FROM scratch\n');
  const sentinel = path.join(tmp, 'must-not-execute');
  const envFile = path.join(repo, '.env');
  writeFileSync(envFile, 'DATABASE_URL=postgres://chat_app:' + PASSWORD + '@teddy-postgres:5432/teddy_chat\nUNSAFE=$(touch "' + sentinel + '")\n');
  const mock = path.join(bin, 'mock.cjs');
  writeFileSync(mock, MOCK);
  chmodSync(mock, 0o755);
  for (const cmd of ['git', 'docker', 'curl']) symlinkSync(mock, path.join(bin, cmd));
  const stateFile = path.join(tmp, 'state.json');
  const trace = path.join(tmp, 'trace.jsonl');
  const name = 'teddy-chat-api';
  const old = { name, owner: options.foreign ? 'other' : 'chat', image: options.foreign ? 'other:latest' : 'chat-api-nest:old', running: options.running !== false };
  const containers = options.empty ? {} : { old };
  if (options.occupied) containers.occupied = { ...old, name: name + '.' + options.occupied };
  writeFileSync(stateFile, JSON.stringify({ containers }));
  writeFileSync(trace, '');
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
    CHAT_DEPLOY_ROOT: root, CHAT_API_ENV_FILE: envFile, CHAT_DOCKER_NETWORK: 'test-infra',
    CHAT_HOST_PORT: '13044', CHAT_API_CONTAINER: name, CHAT_API_IMAGE: 'chat-api-nest:latest',
    CHAT_HEALTH_TIMEOUT_SECONDS: '1', CHAT_TEST_MODE: options.mode ?? '', CHAT_TEST_STATE: stateFile,
    CHAT_TEST_TRACE: trace, CHAT_TEST_REPO: repo, CHAT_TEST_VALIDATOR: path.join(ROOT, 'scripts/validate-production-env.mjs'), CHAT_TEST_PASSWORD: PASSWORD };
  return {
    repo, sentinel, envFile, env,
    run(args = [], overrides = {}, script = SCRIPT) { return spawnSync('bash', [script, ...args], { env: { ...env, ...overrides }, encoding: 'utf8', timeout: 20_000 }); },
    state() { return JSON.parse(readFileSync(stateFile, 'utf8')); },
    trace() { return readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); },
    lockExists() { return existsSync(path.join(repo, '.git/chat-deploy.lock')); },
  };
}

function checkSafe(f, result) {
  assert.equal(existsSync(f.sentinel), false, 'must not source the env file');
  assert.equal((result.stdout + result.stderr + JSON.stringify(f.trace())).includes(PASSWORD), false, 'secret must not leak');
  assert.equal(f.lockExists(), false, 'must release the deployment lock');
  for (const e of f.trace()) {
    if (e.cmd !== 'docker') continue;
    assert.ok(!e.args.includes('prune') && !e.args.includes('volume'), 'must not clean shared infrastructure');
  }
}

test('deployment help and Bash syntax are available without infrastructure', () => {
  assert.equal(spawnSync('bash', ['-n', SCRIPT]).status, 0);
  const r = spawnSync('bash', [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /127\.0\.0\.1 only/);
});

test('dry-run has no Git/Docker/Curl or env execution side effects', t => {
  const f = fixture(t);
  const r = f.run(['--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /127\.0\.0\.1:13044:3044/);
  assert.match(r.stdout, /test-infra/);
  assert.match(r.stdout, /\/api\/health/);
  assert.deepEqual(f.trace(), []);
  checkSafe(f, r);
});

for (const [args, overrides] of [[[''], {}], [['--unexpected'], {}], [[], { CHAT_HOST_PORT: '65536' }], [[], { CHAT_API_CONTAINER: '--other' }], [[], { CHAT_HEALTH_TIMEOUT_SECONDS: '0' }]]) {
  test('invalid invocation fails before external commands: ' + JSON.stringify({ args, overrides }), t => {
    const f = fixture(t);
    const r = f.run(args, overrides);
    assert.notEqual(r.status, 0);
    assert.deepEqual(f.trace(), []);
    checkSafe(f, r);
  });
}

for (const mode of ['branch', 'dirty', 'origin', 'pull', 'build', 'env', 'create']) {
  test('pre-cutover failure preserves the running old container: ' + mode, t => {
    const f = fixture(t, { mode });
    const r = f.run();
    assert.notEqual(r.status, 0, r.stdout);
    assert.equal(f.state().containers.old.name, 'teddy-chat-api');
    assert.equal(f.state().containers.old.running, true);
    assert.ok(!f.trace().some(x => x.cmd === 'docker' && x.args[0] === 'stop'));
    checkSafe(f, r);
  });
}

for (const occupied of ['previous', 'candidate']) {
  test('existing recovery container requires inspection: ' + occupied, t => {
    const f = fixture(t, { occupied });
    const r = f.run();
    assert.notEqual(r.status, 0);
    assert.equal(f.state().containers.old.running, true);
    assert.ok(f.state().containers.occupied);
    assert.ok(!f.trace().some(x => x.cmd === 'docker' && x.args[0] === 'stop'));
    checkSafe(f, r);
  });
}

test('an unrelated container is never replaced', t => {
  const f = fixture(t, { foreign: true });
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.equal(f.state().containers.old.running, true);
  assert.equal(f.state().containers.new, undefined);
  checkSafe(f, r);
});

for (const mode of ['rename', 'start', 'wrong-health', 'exited']) {
  test('failed replacement restores the exact prior container: ' + mode, t => {
    const f = fixture(t, { mode });
    const r = f.run();
    assert.notEqual(r.status, 0, r.stdout);
    assert.equal(f.state().containers.old.name, 'teddy-chat-api');
    assert.equal(f.state().containers.old.running, true);
    assert.equal(f.state().containers.new, undefined);
    checkSafe(f, r);
  });
}

test('rollback does not start an originally stopped container', t => {
  const f = fixture(t, { mode: 'start', running: false });
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.equal(f.state().containers.old.name, 'teddy-chat-api');
  assert.equal(f.state().containers.old.running, false);
  checkSafe(f, r);
});

test('missing runtime env fails before any external action', t => {
  const f = fixture(t);
  rmSync(f.envFile);
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.deepEqual(f.trace(), []);
  checkSafe(f, r);
});

test('deployment lock belonging to another run is preserved', t => {
  const f = fixture(t);
  const lock = path.join(f.repo, '.git/chat-deploy.lock');
  mkdirSync(lock);
  writeFileSync(path.join(lock, 'owner'), 'another deployment');
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(path.join(lock, 'owner'), 'utf8'), 'another deployment');
  assert.equal(f.state().containers.old.running, true);
  assert.ok(!f.trace().some(x => x.cmd === 'docker'));
});

test('git pull cannot cause the running script to read a partially updated implementation', t => {
  const f = fixture(t, { mode: 'self-update' });
  const copy = path.join(path.dirname(f.repo), 'running-deploy.sh');
  writeFileSync(copy, readFileSync(SCRIPT));
  const r = f.run([], { CHAT_TEST_RUNNING_SCRIPT: copy }, copy);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(f.state().containers.new.running, true);
  assert.ok(readFileSync(copy, 'utf8').includes('exit 77'));
  checkSafe(f, r);
});

for (const empty of [false, true]) {
  test('healthy cutover is scoped and bound to loopback; initial=' + empty, t => {
    const f = fixture(t, { empty });
    const r = f.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(f.state().containers.new.name, 'teddy-chat-api');
    assert.equal(f.state().containers.new.running, true);
    assert.equal(f.state().containers.old, undefined);
    assert.ok(f.trace().some(e => e.cmd === 'docker' && e.args[0] === 'create' && e.args.includes('127.0.0.1:13044:3044')));
    assert.ok(f.trace().some(e => e.cmd === 'git' && e.args[2] === 'archive' && e.args[3] === 'HEAD'));
    checkSafe(f, r);
  });
}
