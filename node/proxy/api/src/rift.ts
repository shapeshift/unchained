import { Logger } from '@shapeshiftoss/logger'
import { Request, Response } from 'express'
import { createUpstreamClient, forwardRequest, forwardError, upstreamPath, forwardResponse } from './utils'

const RIFT_API_KEY = process.env.RIFT_API_KEY

if (!RIFT_API_KEY) throw new Error('RIFT_API_KEY env var not set')

const BASE_URL = 'https://api.rift.trade'

export class Rift {
  private logger: Logger

  private client = createUpstreamClient({ headers: { 'X-Api-Key': RIFT_API_KEY } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['rift'] })
  }

  async handler(req: Request, res: Response): Promise<void> {
    const { path } = upstreamPath(req, '/api/v1/rift')

    try {
      forwardResponse(res, await forwardRequest(this.client, req, `${BASE_URL}${path}`))
    } catch (err) {
      forwardError(res, err, this.logger)
    }
  }
}
