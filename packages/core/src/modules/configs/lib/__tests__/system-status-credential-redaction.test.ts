import { buildSystemStatusSnapshot } from '../system-status'
import type { SystemStatusSnapshot } from '../system-status.types'

const DB_PASSWORD = 'PLACEHOLDER_DB_PASSWORD'

function snapshotRevealsPassword(snapshot: SystemStatusSnapshot, password: string): boolean {
  const serialized = JSON.stringify(snapshot)
  if (serialized.includes(password)) return true
  try {
    return decodeURIComponent(serialized).includes(password)
  } catch {
    return false
  }
}

describe('system status database credential redaction', () => {
  const connectionStrings: Array<{ name: string; databaseUrl: string }> = [
    {
      name: 'password query parameter with the user in the authority',
      databaseUrl: `postgresql://dbuser@db.example.com:5432/mercato?password=${DB_PASSWORD}&sslmode=require`,
    },
    {
      name: 'password query parameter without userinfo',
      databaseUrl: `postgresql://db.example.com:5432/mercato?user=dbuser&password=${DB_PASSWORD}`,
    },
    {
      name: 'password query parameter kept after userinfo is cleared',
      databaseUrl: `postgresql://dbuser:${DB_PASSWORD}@db.example.com:5432/mercato?password=${DB_PASSWORD}`,
    },
    {
      name: 'percent-encoded password query parameter',
      databaseUrl: `postgresql://db.example.com:5432/mercato?password=${encodeURIComponent(`${DB_PASSWORD}!`)}`,
    },
    {
      name: 'sslpassword query parameter',
      databaseUrl: `postgresql://dbuser@db.example.com:5432/mercato?sslpassword=${DB_PASSWORD}`,
    },
    {
      name: 'keyword connection string',
      databaseUrl: `host=db.example.com port=5432 dbname=mercato user=dbuser password=${DB_PASSWORD}`,
    },
    {
      name: 'quoted keyword password',
      databaseUrl: `host=db.example.com dbname=mercato user=dbuser password='${DB_PASSWORD}'`,
    },
    {
      name: 'userinfo password',
      databaseUrl: `postgresql://dbuser:${DB_PASSWORD}@db.example.com:5432/mercato?sslmode=require`,
    },
  ]

  it.each(connectionStrings)('does not reveal the database password for $name', ({ databaseUrl }) => {
    const snapshot = buildSystemStatusSnapshot({ DATABASE_URL: databaseUrl })
    expect(snapshotRevealsPassword(snapshot, DB_PASSWORD)).toBe(false)
    expect(snapshotRevealsPassword(snapshot, `${DB_PASSWORD}!`)).toBe(false)
  })

  it('does not reveal a query password when the snapshot is built from process env', () => {
    const previous = process.env.DATABASE_URL
    process.env.DATABASE_URL = `postgresql://db.example.com:5432/mercato?password=${DB_PASSWORD}`
    try {
      const snapshot = buildSystemStatusSnapshot()
      expect(snapshotRevealsPassword(snapshot, DB_PASSWORD)).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = previous
    }
  })
})
