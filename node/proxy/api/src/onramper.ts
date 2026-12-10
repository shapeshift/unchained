import { createHash, createPrivateKey, KeyObject, randomUUID, sign } from 'crypto'
import cors from 'cors'
import { NextFunction, Request, Response } from 'express'
import { isValidAddress } from '@shapeshiftoss/address-validation'
import { getClientIp } from '@shapeshiftoss/common-api'
import { Logger } from '@shapeshiftoss/logger'
import { isRecord } from './utils'

const ONRAMPER_API_KEY = process.env.ONRAMPER_API_KEY
const ONRAMPER_PRIVATE_KEY = process.env.ONRAMPER_PRIVATE_KEY

if (!ONRAMPER_API_KEY) throw new Error('ONRAMPER_API_KEY env var not set')
if (!ONRAMPER_PRIVATE_KEY) throw new Error('ONRAMPER_PRIVATE_KEY env var not set')

const WIDGET_URL = 'https://buy.onramper.com'
const SIGNED_URL_TTL_MS = 5 * 60_000
const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

// only our own frontends may request signed links or receive their redirects
const SHAPESHIFT_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*shapeshift\.com$/i
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|([a-z0-9-]+\.)+localhost)(:\d+)?$/i

const isAppOrigin = (origin: string): boolean => SHAPESHIFT_ORIGIN.test(origin) || LOCAL_ORIGIN.test(origin)

type Wallet = {
  chainId: string
  address: string
}

type Checkout = {
  crypto: string
  fiat: string
  action: 'buy' | 'sell'
  amount?: string
  language: string
  theme: 'light' | 'dark'
  redirectUrl?: string
  wallet?: Wallet
}

const PATTERNS = {
  crypto: /^[a-zA-Z0-9_-]{1,100}$/,
  fiat: /^[A-Z]{3}$/,
  amount: /^(?:0|[1-9]\d{0,14})(?:\.\d{1,18})?$/,
  language: /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/,
}

const CHECKOUT_FIELDS = new Set(['crypto', 'fiat', 'action', 'amount', 'language', 'theme', 'redirectUrl', 'wallet'])

class CheckoutValidationError extends Error {}

const expectString = (value: unknown, pattern: RegExp, name: string): string => {
  if (typeof value !== 'string' || !pattern.test(value)) throw new CheckoutValidationError(`Invalid ${name}`)
  return value
}

const parseRedirectUrl = (value: unknown): string => {
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) {
    throw new CheckoutValidationError('Invalid redirectUrl')
  }
  const redirect = new URL(value)
  // onramper rejects non-https redirects at session creation with redirect_unsafe
  if (redirect.protocol !== 'https:') throw new CheckoutValidationError('Redirect must use https')
  if (!isAppOrigin(redirect.origin) || redirect.username || redirect.password) {
    throw new CheckoutValidationError('Redirect origin is not allowed')
  }
  return redirect.href
}

const parseWallet = (value: unknown): Wallet => {
  if (!isRecord(value)) throw new CheckoutValidationError('Invalid wallet')
  const { chainId, address, ...rest } = value
  if (Object.keys(rest).length || typeof chainId !== 'string' || typeof address !== 'string') {
    throw new CheckoutValidationError('Invalid wallet')
  }
  if (!isValidAddress(chainId, address)) throw new CheckoutValidationError('Invalid wallet address')
  return { chainId, address }
}

const parseCheckout = (body: unknown): Checkout => {
  if (!isRecord(body)) throw new CheckoutValidationError('Invalid checkout')

  for (const key of Object.keys(body)) {
    if (!CHECKOUT_FIELDS.has(key)) throw new CheckoutValidationError(`Unknown field ${key}`)
  }

  const { action, theme } = body
  if (action !== 'buy' && action !== 'sell') throw new CheckoutValidationError('Invalid action')
  if (theme !== 'light' && theme !== 'dark') throw new CheckoutValidationError('Invalid theme')

  const checkout: Checkout = {
    crypto: expectString(body.crypto, PATTERNS.crypto, 'crypto'),
    fiat: expectString(body.fiat, PATTERNS.fiat, 'fiat'),
    action,
    language: expectString(body.language, PATTERNS.language, 'language'),
    theme,
  }

  if (body.amount != null) {
    const amount = expectString(body.amount, PATTERNS.amount, 'amount')
    if (!(Number(amount) > 0)) throw new CheckoutValidationError('Invalid amount')
    checkout.amount = amount
  }

  if (body.redirectUrl != null) checkout.redirectUrl = parseRedirectUrl(body.redirectUrl)

  // sell sends from the user's wallet, so a receive address has nothing to prefill
  if (body.wallet != null && action === 'buy') checkout.wallet = parseWallet(body.wallet)

  return checkout
}

const appCors = cors({ origin: true, methods: ['POST'], maxAge: 600 })

// mounted ahead of the global open cors(), which would otherwise answer preflights from any origin
export const onramperCors = (req: Request, res: Response, next: NextFunction): void => {
  const origin = req.headers.origin
  if (origin !== undefined && !isAppOrigin(origin)) {
    res.status(403).json({ error: 'Origin not allowed' })
    return
  }
  appCors(req, res, next)
}

const loadPrivateKey = (pem: string): KeyObject => {
  const key = createPrivateKey(pem.replace(/\\n/g, '\n'))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('ONRAMPER_PRIVATE_KEY must be an Ed25519 private key')
  return key
}

export class Onramper {
  private logger: Logger
  private key = loadPrivateKey(ONRAMPER_PRIVATE_KEY as string)

  constructor(logger: Logger) {
    this.logger = logger.child({ namespace: ['onramper'] })
  }

  // https://docs.onramper.com/docs/widget-sign-a-url-v2
  private signWidgetUrl(checkout: Checkout, clientIp: string, now = new Date()): string {
    const fields = new URLSearchParams({
      apiKey: ONRAMPER_API_KEY as string,
      endUserIpHash: createHash('sha256').update(clientIp).digest('hex'),
      isAddressEditable: 'true',
      mode: checkout.action,
      defaultCrypto: checkout.crypto,
      onlyCryptos: checkout.crypto,
      defaultFiat: checkout.fiat,
    })

    if (checkout.action === 'sell') {
      fields.set('sell_defaultCrypto', checkout.crypto)
      fields.set('sell_onlyCryptos', checkout.crypto)
      fields.set('sell_defaultFiat', checkout.fiat)
      if (checkout.amount) fields.set('sell_defaultAmount', checkout.amount)
    } else if (checkout.amount) {
      fields.set('defaultAmount', checkout.amount)
    }

    if (checkout.wallet) fields.set('wallets', `${checkout.crypto}:${checkout.wallet.address}`)

    if (checkout.redirectUrl) {
      fields.set('successRedirectUrl', checkout.redirectUrl)
      fields.set('failureRedirectUrl', checkout.redirectUrl)
    }

    fields.sort()

    const timestamp = now.toISOString()
    const nonce = randomUUID()
    const payload = ['ONRAMPER-SIG-V2', timestamp, nonce, 'GET', '/', fields.toString(), '', EMPTY_BODY_SHA256].join(
      '\n'
    )

    const url = new URL(WIDGET_URL)
    url.search = fields.toString()
    url.searchParams.set('sigV2', `v2:${sign(null, Buffer.from(payload), this.key).toString('base64')}`)
    url.searchParams.set('sigV2Timestamp', timestamp)
    url.searchParams.set('sigV2Nonce', nonce)
    // unsigned per spec: Onramper caps it at 30 minutes and the single-use nonce anchors validity
    url.searchParams.set('sigV2Expiry', new Date(now.getTime() + SIGNED_URL_TTL_MS).toISOString())
    url.searchParams.set('sigV2Fields', [...fields.keys()].join(','))
    url.searchParams.set('language', checkout.language)
    url.searchParams.set('themeName', checkout.theme)

    return url.href
  }

  handler(req: Request, res: Response): void {
    res.set('Cache-Control', 'no-store')

    try {
      const checkout = parseCheckout(req.body)
      const ip = getClientIp(req)
      if (!ip) throw new Error('Client ip unavailable')
      const url = this.signWidgetUrl(checkout, ip)
      this.logger.info(
        {
          ip,
          action: checkout.action,
          crypto: checkout.crypto,
          fiat: checkout.fiat,
          walletChainId: checkout.wallet?.chainId,
        },
        'Onramper widget url signed'
      )
      res.status(200).json({ url })
    } catch (err) {
      if (err instanceof CheckoutValidationError) {
        res.status(400).json({ error: err.message })
        return
      }
      this.logger.error(err, 'Onramper signing failed')
      res.status(500).json({ error: 'Internal Server Error' })
    }
  }
}
