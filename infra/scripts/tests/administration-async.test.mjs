import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { withAdministrationDeadline, queryAdministrationSql } from '../administration-async.mjs'
import { recoverableAdministrationEffect, runDeploymentCommand } from '../reconcile-entra-administration.mjs'
import { deploymentFixture } from './fixtures/administration-deployment.mjs'

test('the actual apply CLI can load its SQL helper without waiting on its own module evaluation', () => {
  const coordinator = new URL('../reconcile-entra-administration.mjs', import.meta.url)
  const loader = `
    export async function load(url, context, nextLoad) {
      const loaded = await nextLoad(url, context);
      if (url !== ${JSON.stringify(coordinator.href)}) return loaded;
      const source = String(loaded.source);
      const original = 'await runNormalAdministrationApply(process.env)';
      if (!source.includes(original)) throw new Error('CLI fixture interception no longer matches');
      return {...loaded, source: source.replace(original, \`await (async () => {
        const heartbeat = setInterval(() => {}, 15);
        try {
          const {workloadPrincipalSid} = await import('./bootstrap-sql-entra-users.mjs');
          return {exitCode: 0, ready: true, scope: 'selected-runtime-deployment',
            deployedStacks: ['stack-b'], administrationReady: false,
            principalSid: workloadPrincipalSid('00112233-4455-6677-8899-aabbccddeeff')};
        } finally { clearInterval(heartbeat); }
      })()\`)};
    }
  `
  const result = spawnSync(process.execPath, ['--no-warnings', '--experimental-loader',
    `data:text/javascript,${encodeURIComponent(loader)}`, fileURLToPath(coordinator), 'apply'],
  { encoding: 'utf8', timeout: 10_000 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr.includes('unsettled top-level await'), false)
  const outcome = JSON.parse(result.stdout)
  assert.equal(outcome.principalSid, '0x33221100554477668899aabbccddeeff')
  assert.equal(outcome.administrationReady, false)
})

test('an unresolved SQL request holds the event loop until a classified timeout instead of an unsettled top-level await exit', () => {
  const helper = new URL('../administration-async.mjs', import.meta.url).href
  const source = `
    import {queryAdministrationSql} from ${JSON.stringify(helper)};
    let cancelled=0;
    const pool={request:()=>({query:()=>new Promise(()=>{}),cancel:()=>{cancelled++}})};
    try { await queryAdministrationSql(pool,"SELECT synthetic",{},"runtime SQL role inventory",40); }
    catch(error) {
      console.log(JSON.stringify({code:error.code,operation:error.timedOutOperation,cancelled}));
      process.exitCode=6;
    }
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 10_000 })
  if (result.error) throw result.error
  assert.equal(result.status, 6, result.stderr)
  assert.equal(result.stderr.includes('unsettled top-level await'), false)
  assert.deepEqual(JSON.parse(result.stdout), { code: 'sql_operation_timeout',
    operation: 'runtime SQL role inventory', cancelled: 1 })
})

test('successful and failed SQL requests retain their result/error and clear their timeout without cancellation', async () => {
  let cancelled = 0
  const row = { recordset: [{ Id: 'preserved' }] }
  const request = { query: async () => row, cancel: () => { cancelled++ } }
  assert.equal(await queryAdministrationSql({ request: () => request }, 'SELECT synthetic', {}, 'read', 40), row)
  const error = Object.assign(new Error('synthetic failure'), { code: 'EREQUEST' })
  request.query = async () => { throw error }
  await assert.rejects(queryAdministrationSql({ request: () => request }, 'SELECT synthetic', {}, 'read', 40), error)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(cancelled, 0)
})

test('a nonresponsive operation reports a named deadline and never returns a success fallback', async () => {
  await assert.rejects(withAdministrationDeadline('cleanup', () => new Promise(() => {}),
    { timeoutMs: 30, code: 'sql_cleanup_timeout' }), {
    code: 'sql_cleanup_timeout', timedOutOperation: 'cleanup',
  })

})

test('driver cancellation errors are attached to the timeout instead of being hidden', async () => {
  const query = queryAdministrationSql({ request: () => ({
    query: () => new Promise(() => {}),
    cancel: () => { throw Object.assign(new Error('private driver details'), { code: 'ECANCEL' }) },
  }) }, 'SELECT synthetic', {}, 'stalled query', 30)
  await assert.rejects(query, error => {
    assert.equal(error.code, 'sql_operation_timeout')
    assert.equal(error.cancellationCode, 'ECANCEL')
    assert.equal(error.message.includes('private driver details'), false)
    return true
  })
})

test('a hung post-infrastructure SQL read preserves verified infrastructure and resumes without replaying it', async () => {
  const fixture = await deploymentFixture()
  const journal = await fixture.open()
  let infrastructure = false, effects = 0
  const prepareInfrastructure = () => recoverableAdministrationEffect(journal, 'infrastructure.prepare',
    async () => ({ prepared: infrastructure }), state => state.prepared,
    async () => { effects++; infrastructure = true })
  const stalledWorkloads = () => queryAdministrationSql({ request: () => ({
    query: () => new Promise(() => {}), cancel() {},
  }) }, 'SELECT synthetic', {}, 'runtime SQL role inventory', 40)
  try {
    const failed = await fixture.execute({ prepareInfrastructure, prepareWorkloadAccess: stalledWorkloads })
    assert.equal(failed.ready, false)
    assert.equal(failed.recoveryCode, 'sql_operation_timeout')
    assert.equal(failed.failure.failedStep, 'runtime SQL role inventory')
    assert.equal(fixture.state.committed.authorityVersion, 1)
    assert.equal(journal.snapshot().transition.operations.find(operation => operation.operation === 'infrastructure.prepare').result, 'verified')
    assert.equal(fixture.state.effects.some(effect => effect.startsWith('runtime.prepare:')), false)
    const resumed = await fixture.execute({ prepareInfrastructure })
    assert.equal(resumed.ready, true)
    assert.equal(effects, 1)
  } finally { await fixture.close() }
})

test('timed-out child commands stop their spawned process and return actionable incomplete-deployment metadata', { timeout: 40_000 }, async () => {
  await assert.rejects(runDeploymentCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'],
    { ...process.env, ADMIN_COMMAND_STEP: 'stack-b:package' }, { timeoutMs: 50 }), error => {
    assert.equal(error.code, 'deployment_command_timeout')
    assert.equal(error.commandFailure.category, 'timeout')
    assert.equal(error.commandFailure.step, 'stack-b:package')
    assert.equal(error.commandFailure.timeoutSeconds, 0.05)
    return true
  })

})

test('a failed recovery read-back is reported explicitly without pretending current SQL state was verified', async () => {
  const fixture = await deploymentFixture({ fault: { operation: 'schema.prepare', boundary: 'before-effect' } })
  await fixture.open()
  let reads = 0
  try {
    const result = await fixture.execute({ readActual: async () => {
      if (reads++) throw Object.assign(new Error('private read-back details'), { code: 'ELOGIN' })
      return { committed: structuredClone(fixture.state.committed), sqlAdministrator: structuredClone(fixture.state.sqlAdministrator) }
    } })
    assert.equal(result.ready, false)
    assert.equal(result.recoveryCode, 'injected')
    assert.deepEqual(result.failureReadback, { code: 'ELOGIN' })
    assert.equal(result.sqlAdministrator, 'not-verified')
    assert.deepEqual(fixture.store.contents().transition.recoveryOutcomes.at(-1).failureReadback, result.failureReadback)
    assert.equal(JSON.stringify(result).includes('private read-back details'), false)
  } finally { await fixture.close() }
})
