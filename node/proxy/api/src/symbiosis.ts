import { Logger } from '@shapeshiftoss/logger'
import { Request, Response } from 'express'
import { createUpstreamClient, forwardRequest, forwardError, upstreamPath, forwardResponse } from './utils'

const SYMBIOSIS_API_KEY = process.env.SYMBIOSIS_API_KEY

if (!SYMBIOSIS_API_KEY) throw new Error('SYMBIOSIS_API_KEY env var not set')

const BASE_URL = 'https://api.symbiosis.finance/crosschain'

export class Symbiosis {
  private logger: Logger

  private client = createUpstreamClient({ headers: { 'X-Api-Key': SYMBIOSIS_API_KEY } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['symbiosis'] })
  }

  async handler(req: Request, res: Response): Promise<void> {
    const { path } = upstreamPath(req, '/api/v1/symbiosis')

    try {
      forwardResponse(res, await forwardRequest(this.client, req, `${BASE_URL}${path}`))
    } catch (err) {
      forwardError(res, err, this.logger)
    }
  }
}
