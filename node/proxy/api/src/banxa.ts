import { randomUUID } from 'crypto'
import { Request, Response } from 'express'
import { isIP } from 'net'
import { getClientIp, ipv4Network, ipv6Network } from '@shapeshiftoss/common-api'
import { Logger } from '@shapeshiftoss/logger'
import { appOriginCors, isAppOrigin } from './appOrigin'
import { createUpstreamClient, forwardError, forwardRequest, forwardResponse, isRecord, upstreamPath } from './utils'

const BANXA_API_KEY = process.env.BANXA_API_KEY

if (!BANXA_API_KEY) throw new Error('BANXA_API_KEY env var not set')

const BASE_URL = 'https://api.banxa.com/shapeshift'
const ORDER_FIELDS = ['crypto', 'blockchain', 'fiat', 'walletAddress', 'fiatAmount', 'cryptoAmount', 'paymentMethodId']

class OrderValidationError extends Error {}

const parseOrder = (body: unknown) => {
  if (!isRecord(body)) throw new OrderValidationError('Invalid order')

  return Object.fromEntries(ORDER_FIELDS.filter((key) => key in body).map((key) => [key, body[key]]))
}

// banxa never blocks an unbound family, so the unseen one is bound to a documentation range no one connects from
// https://docs.banxa.com/products/hosted-checkout/docs/api-integration/ip-binding
const ipBinding = (ip: string) => {
  const ipv6 = isIP(ip) === 6
  return [
    { method: 'range', family: 'v4', value: ipv6 ? '192.0.2.0/24' : ipv4Network(ip) },
    { method: 'range', family: 'v6', value: ipv6 ? ipv6Network(ip) : '2001:db8::/64' },
  ]
}

export const banxaCors = appOriginCors(['GET', 'POST'])

export class Banxa {
  private logger: Logger
  private client = createUpstreamClient({ headers: { 'x-api-key': BANXA_API_KEY } })

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['banxa'] })
  }

  // https://docs.banxa.com/products/hosted-checkout/docs/api-integration/get-a-quote
  async quoteHandler(req: Request, res: Response): Promise<void> {
    const { path, search } = upstreamPath(req, '/api/v1/banxa')
    const url = new URL(`${BASE_URL}/v2${path}${search}`)

    // banxa prices for the customer's region, which it would otherwise take from our server
    const ip = getClientIp(req)
    if (ip) url.searchParams.set('ipAddress', ip)

    try {
      forwardResponse(res, await forwardRequest(this.client, req, url.href))
    } catch (err) {
      forwardError(res, err, this.logger)
    }
  }

  // https://docs.banxa.com/products/hosted-checkout/docs/api-integration/create-buy-order
  async orderHandler(req: Request, res: Response): Promise<void> {
    try {
      const { action } = req.params
      const order = parseOrder(req.body)

      const origin = req.headers.origin
      if (!origin || !isAppOrigin(origin)) throw new OrderValidationError('Unsupported application origin')

      const ip = getClientIp(req)
      if (!ip) throw new Error('Client ip unavailable')

      const externalOrderId = randomUUID()
      const response = await this.client.post(`${BASE_URL}/v2/${action}`, {
        ...order,
        redirectUrl: `${origin}/`,
        originalUrl: origin,
        externalOrderId,
        ipBinding: ipBinding(ip),
      })

      this.logger.info({ ip, action, crypto: order.crypto, externalOrderId }, 'Banxa order created')

      forwardResponse(res, response)
    } catch (err) {
      if (err instanceof OrderValidationError) {
        res.status(400).json({ error: err.message })
        return
      }
      forwardError(res, err, this.logger)
    }
  }
}
