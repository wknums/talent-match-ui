import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }))

vi.mock('node:module', () => ({
  createRequire: () => (name: string) => {
    if (name !== 'mssql') throw new Error(`Unexpected driver in Azure SQL retry test: ${name}`)
    return { connect }
  },
}))

beforeEach(() => {
  vi.resetModules()
  connect.mockReset()
  vi.useFakeTimers()
  vi.stubEnv('STORAGE_PROVIDER', 'azuresql')
  vi.stubEnv('AZURE_SQL_AUTH_MODE', 'entra')
  vi.stubEnv('AZURE_SQL_SERVER_FQDN', 'synthetic.database.windows.net')
  vi.stubEnv('AZURE_SQL_DATABASE_NAME', 'synthetic')
  vi.stubEnv('AZURE_SQL_CONNECTION_STRING', undefined)
  vi.stubEnv('AZURE_SQL_WAKEUP_MAX_ATTEMPTS', undefined)
  vi.stubEnv('AZURE_SQL_WAKEUP_INITIAL_DELAY_MS', undefined)
  vi.stubEnv('AZURE_SQL_WAKEUP_MAX_DELAY_MS', undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('Azure SQL connection retries', () => {
  it('closes and invalidates the cached pool so post-infrastructure work opens a fresh connection', async () => {
    const first = { close: vi.fn().mockResolvedValue(undefined) }
    const second = { connected: true }
    connect.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const { getPool, closeAzureSqlPool } = await import('../../server/storage/db')
    expect(await getPool()).toBe(first)
    await closeAzureSqlPool()
    expect(first.close).toHaveBeenCalledTimes(1)
    expect(await getPool()).toBe(second)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('retries socket hang-ups with bounded exponential delay until the serverless database connects', async () => {
    const pool = { connected: true }
    const socket = Object.assign(new Error('Connection lost - socket hang up'), { code: 'ESOCKET' })
    connect.mockRejectedValueOnce(socket).mockRejectedValueOnce(socket).mockRejectedValueOnce(socket)
      .mockResolvedValue(pool)
    const { getPool } = await import('../../server/storage/db')
    const start = Date.now()
    const result = getPool()
    await vi.runAllTimersAsync()

    expect(await result).toBe(pool)
    expect(connect).toHaveBeenCalledTimes(4)
    expect(Date.now() - start).toBe(2000 + 4000 + 8000)
    expect(console.warn).toHaveBeenCalledTimes(3)
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('attempt=4'))
    expect(await getPool()).toBe(pool)
    expect(connect).toHaveBeenCalledTimes(4)
  })

  it.each([
    Object.assign(new Error('Connection lost - socket hang up'), { code: 'ESOCKET' }),
    Object.assign(new Error('Transport failed'), { code: 'ESOCKET' }),
    new Error('Connection lost - socket hang up'),
  ])('uses all eight default attempts for transient socket failures, then surfaces the original error', async error => {
    connect.mockRejectedValue(error)
    const { getPool } = await import('../../server/storage/db')
    const start = Date.now()
    const assertion = expect(getPool()).rejects.toBe(error)
    await vi.runAllTimersAsync()
    await assertion

    expect(connect).toHaveBeenCalledTimes(8)
    expect(console.warn).toHaveBeenCalledTimes(7)
    expect(Date.now() - start).toBe(2000 + 4000 + 8000 + 15000 * 4)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('attempts=8'))
  })

  it('honors the environment-selected retry budget and delay cap', async () => {
    vi.stubEnv('AZURE_SQL_WAKEUP_MAX_ATTEMPTS', '3')
    vi.stubEnv('AZURE_SQL_WAKEUP_INITIAL_DELAY_MS', '1000')
    vi.stubEnv('AZURE_SQL_WAKEUP_MAX_DELAY_MS', '1500')
    const error = Object.assign(new Error('Connection lost'), { code: 'ESOCKET' })
    connect.mockRejectedValue(error)
    const { getPool } = await import('../../server/storage/db')
    const start = Date.now()
    const assertion = expect(getPool()).rejects.toBe(error)
    await vi.runAllTimersAsync()
    await assertion

    expect(connect).toHaveBeenCalledTimes(3)
    expect(Date.now() - start).toBe(2500)
  })

  it('still fails immediately on a non-transient authentication error', async () => {
    const error = Object.assign(new Error('Login failed for user'), { code: 'ELOGIN' })
    connect.mockRejectedValue(error)
    const { getPool } = await import('../../server/storage/db')
    const assertion = expect(getPool()).rejects.toBe(error)
    await vi.runAllTimersAsync()
    await assertion

    expect(connect).toHaveBeenCalledTimes(1)
    expect(console.warn).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('attempts=1'))
  })
})
