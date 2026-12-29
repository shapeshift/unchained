import { Logger } from '@shapeshiftoss/logger'
import axios, { AxiosInstance, AxiosResponse, CreateAxiosDefaults, isAxiosError } from 'axios'
import { Request, Response } from 'express'
import type { CachedResponse } from './cache'

export const MB = 1024 * 1024

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const UPSTREAM_TIMEOUT_MS = 10_000

// about 4x the largest body clients fetch (coingecko coins/list with platforms)
const MAX_UPSTREAM_RESPONSE_BYTES = 16 * MB

const FORWARDED_HEADERS = new Set(['content-type', 'cache-control', 'date', 'age'])

export const pickForwardedHeaders = (headers: object): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([key]) => FORWARDED_HEADERS.has(key.toLowerCase())))

export const upstreamPath = (req: Request, prefix: string): { path: string; search: string } => {
  const queryIndex = req.url.indexOf('?')
  return {
    path: req.path.slice(prefix.length).replace(/\/+$/, ''),
    search: queryIndex === -1 ? '' : req.url.slice(queryIndex),
  }
}

// Raw bodies are forwarded and cached without re-serializing, and every upstream gets the same bounds
export const createUpstreamClient = (config: CreateAxiosDefaults = {}): AxiosInstance =>
  axios.create({
    responseType: 'arraybuffer',
    ...config,
    timeout: UPSTREAM_TIMEOUT_MS,
    maxContentLength: MAX_UPSTREAM_RESPONSE_BYTES,
    // the headers we set are api keys, so they are dropped on a redirect to another origin
    sensitiveHeaders: Object.keys(config.headers ?? {}),
  })

// Express routes HEAD to GET handlers, so anything but POST is forwarded as GET
export const forwardRequest = (
  client: AxiosInstance,
  req: Request,
  url: string,
  timeout?: number
): Promise<AxiosResponse<Buffer>> => {
  const isPost = req.method === 'POST'
  return client.request({ method: isPost ? 'POST' : 'GET', url, data: isPost ? req.body : undefined, timeout })
}

export const forwardResponse = (
  res: Response,
  { status, headers, data }: Pick<AxiosResponse, 'status' | 'headers' | 'data'>
): void => {
  res.set(pickForwardedHeaders(headers))
  res.status(status).send(data)
}

export const sendCached = (res: Response, cached: CachedResponse): void =>
  forwardResponse(res.set('X-Cache', 'HIT'), cached)

const setRetryAfter = (res: Response, retryAfter: string): void => {
  res.set('Retry-After', retryAfter)
  res.append('Access-Control-Expose-Headers', 'Retry-After')
}

// Forwards upstream failures as-is; anything else is ours, so it is logged and kept out of the response
export const forwardError = (res: Response, err: unknown, logger: Logger): void => {
  const path = res.req.path

  if (!isAxiosError(err)) {
    const error = err instanceof Error ? { message: err.message, stack: err.stack } : String(err)
    logger.error({ error, path }, 'proxy request failed')
    res.status(500).send('Internal Server Error')
    return
  }

  // No response means the upstream timed out or dropped the connection
  if (!err.response) {
    const timedOut = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT'
    logger.error({ code: err.code, path }, 'upstream request failed without a response')
    res.status(timedOut ? 504 : 502).send(timedOut ? 'Gateway Timeout' : 'Bad Gateway')
    return
  }

  const { status, headers, data } = err.response

  // Callers never send upstream credentials, so auth failures usually mean our key or plan is bad
  if (status === 401 || status === 403) {
    logger.error(
      { statusCode: status, data: Buffer.isBuffer(data) ? data.toString() : data, path },
      'upstream rejected the proxy request'
    )
  }

  // Raw buffer bodies need the upstream type restored, otherwise express sends them as octet-stream
  const contentType = headers['content-type']
  if (typeof contentType === 'string') res.type(contentType)

  const retryAfter = headers['retry-after']
  if (typeof retryAfter === 'string') setRetryAfter(res, retryAfter)

  res.status(status).send(data || 'Internal Server Error')
}
