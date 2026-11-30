import { Logger } from '@shapeshiftoss/logger'
import { Request, Response } from 'express'
import { createUpstreamClient, forwardRequest, forwardError, upstreamPath, forwardResponse } from './utils'

const KYBER_API_KEY = process.env.KYBER_API_KEY

if (!KYBER_API_KEY) throw new Error('KYBER_API_KEY env var not set')

const BASE_URL = 'https://api.kyberswap.com/swap'

// Matches the `source` web sends on route/build, so routes and builds attribute to the same client
const CLIENT_ID = 'shapeshift'

export class Kyber {
  private logger: Logger
  private client = createUpstreamClient({ headers: { 'X-Api-Key': KYBER_API_KEY, 'X-Client-Id': CLIENT_ID } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['kyber'] })
  }

  // Routes pin the chain slug to [a-z0-9-]+, so the path cannot escape the /swap gateway
  async handler(req: Request, res: Response): Promise<void> {
    const { path, search } = upstreamPath(req, '/api/v1/kyber')

    try {
      forwardResponse(res, await forwardRequest(this.client, req, `${BASE_URL}${path}${search}`))
    } catch (err) {
      forwardError(res, err, this.logger)
    }
  }
}
