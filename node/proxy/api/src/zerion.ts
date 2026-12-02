import { Logger } from '@shapeshiftoss/logger'
import { isAxiosError } from 'axios'
import { Request, Response } from 'express'
import { LRUCache } from 'lru-cache'
import { ResponseCache, sweepStale } from './cache'
import { createUpstreamClient, forwardError, upstreamPath, sendCached, forwardResponse, MB } from './utils'

const ZERION_API_KEY = process.env.ZERION_API_KEY

if (!ZERION_API_KEY) throw new Error('ZERION_API_KEY env var not set')

const CACHE_TTL_MS = 60_000
// tokens zerion has no data for are requested on every portfolio load, but some gain charts later
const NOT_FOUND_CACHE_TTL_MS = 60 * 60_000
const UNKNOWN_CACHE_TTL_MS = 24 * 60 * 60_000
const MAX_UNKNOWN_CACHE_ENTRIES = 50_000
const MAX_FUNGIBLE_CACHE_ENTRIES = 50_000
const MAX_IMPLEMENTATIONS = 25
const IMPLEMENTATIONS_FILTER = 'filter[fungible_implementations]'
const BASE_URL = 'https://api.zerion.io/v1'

// zerion's collection path ends in a slash and 301s without it, while item paths must not
const FUNGIBLES_PATH = '/fungibles/'

type Fungible = {
  id: string
  attributes: { implementations: Array<{ chain_id: string; address: string | null }> }
}

const toImplementationKey = (chainId: string, address: string): string =>
  `${chainId}:${address.startsWith('0x') ? address.toLowerCase() : address}`

export class Zerion {
  private logger: Logger
  private responseCache = new ResponseCache({ maxBytes: 64 * MB, maxEntryBytes: 8 * MB })
  private fungibleCache = new LRUCache<string, Fungible>({ max: MAX_FUNGIBLE_CACHE_ENTRIES, ttl: CACHE_TTL_MS })
  private unknownCache = new LRUCache<string, true>({ max: MAX_UNKNOWN_CACHE_ENTRIES, ttl: UNKNOWN_CACHE_TTL_MS })

  private client = createUpstreamClient({ headers: { Authorization: `Basic ${ZERION_API_KEY}` } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['zerion'] })
    sweepStale(this.fungibleCache, this.unknownCache)
  }

  async handler(req: Request, res: Response): Promise<void> {
    const implementations = this.getImplementations(req)
    if (implementations) return this.handleImplementations(implementations, res)

    const { path, search } = upstreamPath(req, '/api/v1/zerion')
    const url = `${path === '/fungibles' ? FUNGIBLES_PATH : path}${search}`

    const cached = this.responseCache.get(url)
    if (cached) return sendCached(res, cached)

    res.set('X-Cache', 'MISS')

    try {
      const { status, headers, data } = await this.client.get<Buffer>(`${BASE_URL}${url}`)
      this.responseCache.set(url, { status, headers, data }, CACHE_TTL_MS)
      forwardResponse(res, { status, headers, data })
    } catch (err) {
      if (isAxiosError<Buffer>(err) && err.response?.status === 404) {
        const { status, headers, data } = err.response
        this.responseCache.set(url, { status, headers, data }, NOT_FOUND_CACHE_TTL_MS)
      }

      forwardError(res, err, this.logger)
    }
  }

  private getImplementations(req: Request): Array<string> | undefined {
    const { searchParams } = new URL(req.url, 'http://localhost')

    if (upstreamPath(req, '/api/v1/zerion').path !== '/fungibles') return
    if ([...searchParams.keys()].join() !== IMPLEMENTATIONS_FILTER) return

    const pairs = (searchParams.get(IMPLEMENTATIONS_FILTER) ?? '').split(',')

    // oversized or malformed lookups go to zerion as is, so it returns its own validation error
    if (pairs.length > MAX_IMPLEMENTATIONS) return

    const implementations = new Set<string>()
    for (const pair of pairs) {
      const [chainId, ...rest] = pair.trim().split(':')
      const address = rest.join(':')
      if (!chainId || !address) return
      implementations.add(toImplementationKey(chainId, address))
    }

    return [...implementations]
  }

  private async handleImplementations(implementations: Array<string>, res: Response): Promise<void> {
    const results = new Map<string, Fungible>()
    const misses: Array<string> = []

    for (const implementation of implementations) {
      const cached = this.fungibleCache.get(implementation)
      if (cached) {
        results.set(implementation, cached)
      } else if (!this.unknownCache.has(implementation)) {
        misses.push(implementation)
      }
    }

    if (misses.length) {
      try {
        const found = await this.fetchFungibles(misses)
        found.forEach((fungible, implementation) => results.set(implementation, fungible))
      } catch (err) {
        return forwardError(res, err, this.logger)
      }
    }

    // one fungible can cover several requested implementations (e.g. usdc on base and arbitrum)
    const fungibles = new Map<string, Fungible>()
    for (const implementation of implementations) {
      const fungible = results.get(implementation)
      if (fungible) fungibles.set(fungible.id, fungible)
    }

    res.set('X-Cache', misses.length ? 'MISS' : 'HIT').json({ data: [...fungibles.values()] })
  }

  private async fetchFungibles(implementations: Array<string>): Promise<Map<string, Fungible>> {
    const fungibles = await this.client
      .get<{ data: Array<Fungible> }>(`${BASE_URL}${FUNGIBLES_PATH}`, {
        params: { [IMPLEMENTATIONS_FILTER]: implementations.join(',') },
        responseType: 'json',
      })
      .then(({ data }) => data.data)
      // zerion answers 404 instead of an empty list when none of the implementations are known
      .catch((err) => {
        if (isAxiosError(err) && err.response?.status === 404) return []
        throw err
      })

    const found = new Map<string, Fungible>()
    for (const fungible of fungibles) {
      for (const { chain_id, address } of fungible.attributes.implementations) {
        if (address) found.set(toImplementationKey(chain_id, address), fungible)
      }
    }

    // every implementation of a found fungible is cached, so lookups on its other chains hit too
    found.forEach((fungible, implementation) => {
      this.fungibleCache.set(implementation, fungible)
      this.unknownCache.delete(implementation)
    })
    implementations.forEach(
      (implementation) => !found.has(implementation) && this.unknownCache.set(implementation, true)
    )

    return found
  }
}
