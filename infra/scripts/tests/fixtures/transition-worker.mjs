import { deploymentFixture } from './administration-deployment.mjs'
import { remoteTransitionStore } from './transition-http-store.mjs'

const store = remoteTransitionStore(process.env.TEST_STORAGE_URL)
const configuration = JSON.parse(process.env.TEST_CASE)
const fixture = await deploymentFixture({ ...configuration, store })
let opened = false
try {
  const results = []
  for (let attempt = 0; attempt < 10; attempt++) {
    await fixture.open(process.env.TEST_OWNER)
    opened = true
    if (!attempt) await store.barrier()
    results.push(await fixture.execute())
    await fixture.close(); opened = false
  }
  console.log(JSON.stringify({ fixtureWorker: true, results, effects: fixture.state.effects, preserved: fixture.state.preserved }))
} catch (error) {
  if (error.statusCode !== 409) throw error
  console.log(JSON.stringify({ fixtureWorker: true, ready: false, code: 'transition_fence_conflict', effects: fixture.state.effects }))
  process.exitCode = 8
} finally { if (opened) await fixture.close() }
