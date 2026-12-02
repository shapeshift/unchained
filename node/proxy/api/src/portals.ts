import { Logger } from '@shapeshiftoss/logger'
import { Request, Response } from 'express'
import { ResponseCache } from './cache'
import { MB, createUpstreamClient, forwardError, forwardResponse, sendCached, upstreamPath } from './utils'

const PORTALS_API_KEY = process.env.PORTALS_API_KEY

if (!PORTALS_API_KEY) throw new Error('PORTALS_API_KEY env var not set')

const ttlByPath: Partial<Record<string, number>> = {
  '/v2/platforms': 60_000 * 30,
  '/v2/tokens': 60_000 * 5,
  '/v2/tokens/history': 60_000 * 5,
}

const BASE_URL = 'https://api.portals.fi'

// final quotes are a single call web allows 60s for, unlike rate estimates which it cuts off at 10s
const QUOTE_TIMEOUT_MS = 30_000

export class Portals {
  private logger: Logger
  private responseCache = new ResponseCache({ maxBytes: 64 * MB, maxEntryBytes: 8 * MB })
  private client = createUpstreamClient({ headers: { Authorization: `Bearer ${PORTALS_API_KEY}` } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['portals'] })
  }

  async handler(req: Request, res: Response): Promise<void> {
    const { path, search } = upstreamPath(req, '/api/v1/portals')
    const url = `${path}${search}`
    const ttl = ttlByPath[path]

    const cached = ttl && this.responseCache.get(url)
    if (cached) return sendCached(res, cached)

    if (ttl) res.set('X-Cache', 'MISS')

    try {
      const timeout = path === '/v2/portal' ? QUOTE_TIMEOUT_MS : undefined
      const { status, headers, data } = await this.client.get<Buffer>(`${BASE_URL}${url}`, { timeout })

      if (ttl) this.responseCache.set(url, { status, headers, data }, ttl)

      forwardResponse(res, { status, headers, data })
    } catch (err) {
      forwardError(res, err, this.logger)
    }
  }
}
