import { ApiError as BlockbookApiError } from '@shapeshiftoss/blockbook'
import { ApiError } from '.'
import axios, { CreateAxiosDefaults, isAxiosError } from 'axios'
import axiosRetry, { isNetworkOrIdempotentRequestError } from 'axios-retry'
import { IncomingMessage, STATUS_CODES } from 'http'
import { isIP } from 'net'
import ipaddr from 'ipaddr.js'
import { BaseError as ViemError } from 'viem'

const MAX_PAGE_SIZE = 100

const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : value
}

const canonicalIp = (ip: string): string => {
  try {
    const addr = ipaddr.process(ip)
    return addr instanceof ipaddr.IPv6 ? addr.toRFC5952String() : addr.toString()
  } catch {
    return ''
  }
}

export const ipv4Network = (ip: string): string => `${ipaddr.IPv4.networkAddressFromCIDR(`${ip}/24`).toString()}/24`

export const ipv6Network = (ip: string): string =>
  `${ipaddr.IPv6.networkAddressFromCIDR(`${ip}/64`).toRFC5952String()}/64`

export const getClientIp = (req: IncomingMessage): string => {
  const realIp = header(req, 'x-real-ip')?.trim()
  const ip = realIp && isIP(realIp) ? realIp : req.socket.remoteAddress
  return ip ? canonicalIp(ip) : ''
}

// matches the moralis sdk error shape without depending on @moralisweb3/common-core directly
const isMoralisError = (err: unknown): err is Error & { details?: { status?: number } } =>
  err instanceof Error && (err as { isMoralisError?: boolean }).isMoralisError === true

export function validatePageSize(pageSize: number): void {
  if (pageSize <= 0) throw new ApiError('Bad Request', 422, 'page size must be greater than 0')
  if (pageSize > MAX_PAGE_SIZE) throw new ApiError('Bad Request', 422, `Max allowed page size is ${MAX_PAGE_SIZE}`)
}

export const handleError = (err: unknown): ApiError => {
  if (err instanceof ApiError) return err

  if (isAxiosError(err)) {
    if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
      return new ApiError('Gateway Timeout', 504, err.message || 'Request timeout')
    }

    return new ApiError(
      err.response?.statusText || 'Internal Server Error',
      err.response?.status ?? 500,
      JSON.stringify(err.response?.data?.error) || err.response?.data?.message || err.message
    )
  }

  if (err instanceof BlockbookApiError) {
    return new ApiError(err.response?.statusText || 'Internal Server Error', err.response?.status ?? 500, err.message)
  }

  // moralis sdk request errors carry the upstream status, pass client errors through instead of masking them as 500
  if (isMoralisError(err)) {
    const status = err.details?.status
    if (status === 400 || status === 404) {
      return new ApiError(STATUS_CODES[status] ?? 'Bad Request', status, err.message)
    }
  }

  if (err instanceof ViemError) {
    const message = err.details ? `${err.shortMessage} ${err.details}` : err.shortMessage
    return new ApiError('Internal Server Error', 500, message || 'unknown error')
  }

  if (err instanceof Error) {
    return new ApiError('Internal Server Error', 500, err.message || 'unknown error')
  }

  return new ApiError('Internal Server Error', 500, 'unknown error')
}

type RetryConfig = {
  retries?: number
  delayFactor?: number
}

export const createAxiosRetry = (config: RetryConfig, axiosParams?: CreateAxiosDefaults) => {
  const axiosWithRetry = axios.create(axiosParams)

  axiosRetry(axiosWithRetry, {
    shouldResetTimeout: true,
    retries: config.retries ?? 3,
    retryDelay: (retryCount, err) => {
      // don't add delay on top of request timeout
      if (err.code === 'ECONNABORTED') return 0
      // add exponential delay for network errors
      return axiosRetry.exponentialDelay(retryCount, undefined, config.delayFactor ?? 500)
    },
    retryCondition: (err) =>
      isNetworkOrIdempotentRequestError(err) ||
      (err.response && err.response.status > 404 && err.response.status < 600) ||
      err.code === 'ECONNABORTED',
  })

  return axiosWithRetry
}

export const exponentialDelay = async (retryCount: number, delayFactor = 500) =>
  new Promise((resolve) => setTimeout(resolve, axiosRetry.exponentialDelay(retryCount, undefined, delayFactor)))

// caches a successful result for ttl ms and shares one in-flight fetch between concurrent callers, failures are not cached
export class AsyncCache<T> {
  private readonly fetch: () => Promise<T>
  private readonly ttl: number

  private cached?: { value: T; expires: number }
  private inflight?: Promise<T>

  constructor(fetch: () => Promise<T>, ttl: number) {
    this.fetch = fetch
    this.ttl = ttl
  }

  async get(): Promise<T> {
    if (this.cached && this.cached.expires > Date.now()) return this.cached.value

    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => {
        this.inflight = undefined
      })
    }

    return this.inflight
  }

  private async refresh(): Promise<T> {
    // the ttl runs from the start of the fetch, which is when the data was sampled
    const fetchedAt = Date.now()
    const value = await this.fetch()
    this.cached = { value, expires: fetchedAt + this.ttl }
    return value
  }
}

let _rpcId = Math.floor(Math.random() * 1e6)
export const rpcId = (): number => {
  _rpcId = (_rpcId + 1) & 0x7fffffff
  if (_rpcId === 0) _rpcId = 1
  return _rpcId
}
