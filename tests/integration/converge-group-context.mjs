// Isolated cross-stack SQLite test peer. Input contains synthetic fixtures only.
import { createInterface } from 'node:readline'
import { initializeDatabase, getPool } from '../../server/storage/db.ts'
import { accessManagementRepo } from '../../server/storage/repos/access-management-repo.ts'

const request = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'))
await initializeDatabase()
console.log('READY')
for await (const line of createInterface({ input: process.stdin })) {
  if (line !== 'GO') throw new Error('Invalid synthetic test-peer command')
  try {
    await accessManagementRepo.convergeSystemAdministratorContext(request,
      () => new Date(request.evidence.collectedAt))
    console.log('CONVERGED')
  } finally { await (await getPool()).close() }
  break
}
