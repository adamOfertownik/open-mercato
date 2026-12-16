/** @jest-environment node */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Redis } from 'ioredis'
import { collectCrudCacheStats } from '@open-mercato/shared/lib/crud/cache-stats'
import { purgeConfiguredCachePatternsAcrossTenantScopes, createCacheService } from '../service'
import { createRedisStrategy } from '../strategies/redis'
import { runWithCacheTenant } from '../tenantContext'
import type { CacheStrategy } from '../types'

const TENANT_ID = 'tenant-attacker'
const OWN_KEY = 'crud|customers.person|GET|/api/customers'
const SMALL_UNRELATED_KEYS = 100_000
const LARGE_UNRELATED_KEYS = 800_000
const MAX_STALL_GROWTH = 4

jest.setTimeout(120_000)

type StallSample = Record<string, number>

async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('Could not reserve a local port'))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

function elapsedMs(startedAt: bigint): number {
  return Number(process.hrtime.bigint() - startedAt) / 1e6
}

async function maxPingDuring(probe: Redis, startWork: () => Promise<unknown>): Promise<number> {
  let settled = false
  const work = startWork().finally(() => {
    settled = true
  })
  const sample = (async () => {
    let maxPingMs = 0
    while (!settled) {
      const startedAt = process.hrtime.bigint()
      await probe.ping()
      maxPingMs = Math.max(maxPingMs, elapsedMs(startedAt))
    }
    return maxPingMs
  })()
  await work
  return sample
}

describe('Redis cache listings must not stall other clients as unrelated keys grow', () => {
  let redisProcess: ChildProcessWithoutNullStreams
  let redisDir = ''
  let redisUrl = ''
  let admin: Redis
  let probe: Redis
  let cache: CacheStrategy
  let strategy: CacheStrategy

  beforeAll(async () => {
    const port = await reservePort()
    redisDir = await mkdtemp(path.join(os.tmpdir(), 'om-cache-redis-'))
    redisUrl = `redis://127.0.0.1:${port}`
    redisProcess = spawn('redis-server', [
      '--port', String(port),
      '--bind', '127.0.0.1',
      '--protected-mode', 'yes',
      '--enable-debug-command', 'yes',
      '--save', '',
      '--appendonly', 'no',
      '--dir', redisDir,
      '--dbfilename', 'dump.rdb',
      '--logfile', '',
      '--daemonize', 'no',
    ], { stdio: ['ignore', 'pipe', 'pipe'] })

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('redis-server did not accept connections')), 10_000)
      const onChunk = (chunk: Buffer) => {
        if (!chunk.toString().includes('Ready to accept connections')) return
        clearTimeout(timer)
        resolve()
      }
      redisProcess.stdout.on('data', onChunk)
      redisProcess.stderr.on('data', onChunk)
      redisProcess.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      redisProcess.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`redis-server exited before it was ready (${code})`))
      })
    })

    const redisOptions = { maxRetriesPerRequest: 1, retryStrategy: () => null }
    admin = new Redis(redisUrl, redisOptions)
    probe = new Redis(redisUrl, redisOptions)
    cache = createCacheService({ strategy: 'redis', redisUrl })
    strategy = createRedisStrategy(redisUrl)
    await probe.ping()
  })

  afterAll(async () => {
    await strategy.close?.()
    await cache.close?.()
    await admin?.quit()
    await probe?.quit()
    if (redisProcess && redisProcess.exitCode === null) {
      redisProcess.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          redisProcess.kill('SIGKILL')
          resolve()
        }, 2_000)
        redisProcess.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    if (redisDir) await rm(redisDir, { recursive: true, force: true })
  })

  async function loadUnrelatedKeys(count: number): Promise<void> {
    await admin.flushall()
    await admin.call('DEBUG', 'POPULATE', String(count), 'queue:job:', '8')
    const before = await admin.dbsize()
    await runWithCacheTenant(TENANT_ID, () => cache.set(OWN_KEY, { present: true }))
    const after = await admin.dbsize()
    expect(after).toBeGreaterThan(before)
  }

  async function sampleStalls(count: number): Promise<{ stalls: StallSample; ownKeyListed: boolean }> {
    await loadUnrelatedKeys(count)
    let ownKeyListed = false
    const stalls: StallSample = {}

    stalls.crudCacheStats = await maxPingDuring(probe, async () => {
      const stats = await runWithCacheTenant(TENANT_ID, () => collectCrudCacheStats(cache))
      ownKeyListed = stats.segments.some((segment) => segment.keys.includes(OWN_KEY))
    })
    stalls.serviceStats = await maxPingDuring(probe, () => runWithCacheTenant(TENANT_ID, () => cache.stats()))
    stalls.serviceCleanup = await maxPingDuring(probe, () => cache.cleanup?.() ?? Promise.resolve(0))
    stalls.crossTenantPatternPurge = await maxPingDuring(probe, () => purgeConfiguredCachePatternsAcrossTenantScopes(
      ['zzz-absent-pattern-*'],
      { strategy: 'redis', redisUrl },
    ))
    stalls.strategyKeys = await maxPingDuring(probe, () => strategy.keys())
    stalls.strategyStats = await maxPingDuring(probe, () => strategy.stats())
    stalls.strategyCleanup = await maxPingDuring(probe, () => strategy.cleanup?.() ?? Promise.resolve(0))
    stalls.strategyClear = await maxPingDuring(probe, () => strategy.clear())

    return { stalls, ownKeyListed }
  }

  it('keeps concurrent commands moving while one tenant lists cache keys', async () => {
    const small = await sampleStalls(SMALL_UNRELATED_KEYS)
    const large = await sampleStalls(LARGE_UNRELATED_KEYS)

    expect(large.ownKeyListed).toBe(true)

    const offenders = Object.keys(large.stalls).flatMap((operation) => {
      const smallMs = Math.max(small.stalls[operation] ?? 0, 0.5)
      const largeMs = large.stalls[operation] ?? 0
      const growth = largeMs / smallMs
      if (growth < MAX_STALL_GROWTH) return []
      return [{ operation, smallMs, largeMs, growth }]
    })
    expect(offenders).toEqual([])
  })
})
