import { Logger } from '@shapeshiftoss/logger'
import { isAxiosError } from 'axios'
import { Request, Response } from 'express'
import { createUpstreamClient, forwardRequest, forwardError, upstreamPath, forwardResponse } from './utils'

const ACROSS_API_KEY = process.env.ACROSS_API_KEY

if (!ACROSS_API_KEY) throw new Error('ACROSS_API_KEY env var not set')

const BASE_URL = 'https://api.across.to'

// The API wraps errors in `error` while its gateway (401/429) returns them flat, so callers always get the flat shape
const flattenError = (err: unknown): unknown => {
  if (!isAxiosError(err) || !Buffer.isBuffer(err.response?.data)) return err

  try {
    const body = JSON.parse(err.response.data.toString())
    if (typeof body?.error === 'object' && body.error !== null) {
      err.response.data = Buffer.from(JSON.stringify(body.error))
    }
  } catch {
    // Non-JSON bodies are forwarded untouched
  }

  return err
}

export class Across {
  private logger: Logger

  private client = createUpstreamClient({ headers: { Authorization: `Bearer ${ACROSS_API_KEY}` } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['across'] })
  }

  async handler(req: Request, res: Response): Promise<void> {
    const { path } = upstreamPath(req, '/api/v1/across')

    try {
      forwardResponse(res, await forwardRequest(this.client, req, `${BASE_URL}${path}`))
    } catch (err) {
      forwardError(res, flattenError(err), this.logger)
    }
  }
}
