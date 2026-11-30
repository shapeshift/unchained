import { Logger } from '@shapeshiftoss/logger'
import { AxiosResponse, isAxiosError } from 'axios'
import { Request, Response } from 'express'
import { CachedResponse, ResponseCache } from './cache'
import { createUpstreamClient, forwardError, upstreamPath, sendCached, forwardResponse, MB } from './utils'

const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY

if (!COINGECKO_API_KEY) throw new Error('COINGECKO_API_KEY env var not set')

const CACHE_TTL_MS = 5 * 60_000
const BASE_URL = 'https://pro-api.coingecko.com/api/v3'

const MINUTE = 60
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// align market chart ranges to buckets matching coingecko's data granularity (5m < 1d, hourly <= 90d, daily beyond)
// so requests for the same chart share a cache entry, and round the end up so the latest data point is included
const normalize = (url: string): { url: string; ttl: number } => {
  const [path, query] = url.split('?')
  if (!path.endsWith('/market_chart/range') || !query) return { url, ttl: CACHE_TTL_MS }

  const params = new URLSearchParams(query)
  const from = Number(params.get('from'))
  const to = Number(params.get('to'))
  if (!from || !to || to <= from) return { url, ttl: CACHE_TTL_MS }

  const span = to - from
  const [bucket, maxSpan] =
    span < DAY ? [5 * MINUTE, DAY - 5 * MINUTE] : span <= 90 * DAY ? [HOUR, 90 * DAY] : [DAY, Infinity]

  // clamp the rounded range so it can't cross into a coarser granularity
  const end = Math.ceil(to / bucket) * bucket
  const start = Math.max(Math.floor(from / bucket) * bucket, end - maxSpan)

  params.set('from', String(start))
  params.set('to', String(end))
  params.sort()

  return { url: `${path}?${params}`, ttl: Math.min(bucket, HOUR) * 1000 }
}

export class CoinGecko {
  private logger: Logger
  private inflight = new Map<string, Promise<CachedResponse>>()

  // coins/list with platforms is the largest body clients fetch, at about 4 MB
  private responseCache = new ResponseCache({ maxBytes: 128 * MB, maxEntryBytes: 8 * MB })

  private client = createUpstreamClient({ headers: { 'x-cg-pro-api-key': COINGECKO_API_KEY } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['coingecko'] })
  }

  async handler(req: Request, res: Response): Promise<void> {
    const { path, search } = upstreamPath(req, '/api/v1/markets')
    const { url, ttl } = normalize(`${path}${search}`)

    const cached = this.responseCache.get(url)
    if (cached) return sendCached(res, cached)

    res.set('X-Cache', 'MISS')

    try {
      // concurrent misses for the same url share a single upstream request
      let request = this.inflight.get(url)
      if (!request) {
        request = this.fetch(url, ttl).finally(() => this.inflight.delete(url))
        this.inflight.set(url, request)
      }

      forwardResponse(res, await request)
    } catch (err) {
      forwardError(res, err, this.logger)
    }
  }

  private async fetch(url: string, ttl: number): Promise<CachedResponse> {
    const cache = ({ status, headers, data }: AxiosResponse<Buffer>): CachedResponse => {
      const response = { status, headers, data }
      this.responseCache.set(url, response, ttl)
      return response
    }

    try {
      return cache(await this.client.get<Buffer>(`${BASE_URL}${url}`))
    } catch (err) {
      // unknown coins/contracts are stable, so cache not found responses to avoid repeat upstream calls
      if (isAxiosError<Buffer>(err) && err.response?.status === 404) return cache(err.response)

      throw err
    }
  }
}
