import { Logger } from '@shapeshiftoss/logger'
import { Request, Response } from 'express'
import { createUpstreamClient, forwardRequest, forwardError, upstreamPath, forwardResponse } from './utils'

const RIFT_API_KEY = process.env.RIFT_API_KEY

if (!RIFT_API_KEY) throw new Error('RIFT_API_KEY env var not set')

const BASE_URL = 'https://api.rift.trade'

// optimal quotes give every venue up to 10s to answer, so they can outlast the default timeout
const QUOTE_TIMEOUT_MS = 15_000

export class Rift {
  private logger: Logger

  private client = createUpstreamClient({ headers: { 'X-Api-Key': RIFT_API_KEY } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['rift'] })
  }

  async handler(req: Request, res: Response): Promise<void> {
    const { path } = upstreamPath(req, '/api/v1/rift')
    const timeout = path === '/quote' ? QUOTE_TIMEOUT_MS : undefined

    try {
      forwardResponse(res, await forwardRequest(this.client, req, `${BASE_URL}${path}`, timeout))
    } catch (err) {
      forwardError(res, err, this.logger)
    }
  }
}
