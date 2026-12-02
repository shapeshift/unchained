import { Logger } from '@shapeshiftoss/logger'
import { Request, Response } from 'express'
import { createUpstreamClient, forwardRequest, forwardError, upstreamPath, forwardResponse } from './utils'

const ZRX_API_KEY = process.env.ZRX_API_KEY

if (!ZRX_API_KEY) throw new Error('ZRX_API_KEY env var not set')

const BASE_URL = 'https://api.0x.org'

export class Zrx {
  private logger: Logger
  private client = createUpstreamClient({ headers: { '0x-api-key': ZRX_API_KEY, '0x-version': 'v2' } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['zrx'] })
  }

  async handler(req: Request, res: Response): Promise<void> {
    const { path, search } = upstreamPath(req, '/api/v1/zrx')

    try {
      forwardResponse(res, await forwardRequest(this.client, req, `${BASE_URL}${path}${search}`))
    } catch (err) {
      forwardError(res, err, this.logger)
    }
  }
}
