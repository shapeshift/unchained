import { AxiosResponse } from 'axios'
import { LRUCache } from 'lru-cache'
import { pickForwardedHeaders } from './utils'

export type CachedResponse = Pick<AxiosResponse<Buffer>, 'status' | 'headers' | 'data'>

type ResponseCacheOptions = {
  // total bytes held by the cache before least recently used entries are evicted
  maxBytes: number
  // responses larger than this are served but never cached
  maxEntryBytes: number
}

// rough allowance for the key, status and forwarded headers kept with each body
const ENTRY_OVERHEAD_BYTES = 1024

const sizeOf = (key: string, response: CachedResponse): number =>
  key.length + (Buffer.isBuffer(response.data) ? response.data.length : 0) + ENTRY_OVERHEAD_BYTES

// lru-cache only drops expired entries when they are read or evicted, so sweep them to release their memory
export const sweepStale = (...caches: Array<{ purgeStale(): boolean }>): void => {
  setInterval(() => caches.forEach((cache) => cache.purgeStale()), 60_000).unref()
}

export class ResponseCache {
  private cache: LRUCache<string, CachedResponse>

  constructor({ maxBytes, maxEntryBytes }: ResponseCacheOptions) {
    this.cache = new LRUCache<string, CachedResponse>({
      maxSize: maxBytes,
      maxEntrySize: maxEntryBytes,
    })
    sweepStale(this.cache)
  }

  get(key: string): CachedResponse | undefined {
    return this.cache.get(key)
  }

  set(key: string, response: CachedResponse, ttl: number): void {
    const entry = { ...response, headers: pickForwardedHeaders(response.headers) }
    this.cache.set(key, entry, { ttl, size: sizeOf(key, entry) })
  }
}
