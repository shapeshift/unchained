import express from 'express'
import { join } from 'path'
import swaggerUi from 'swagger-ui-express'
import { createWebsocketServer, middleware } from '@shapeshiftoss/common-api'
import { Logger } from '@shapeshiftoss/logger'
import { RegisterRoutes } from './routes'
import { CoinGecko } from './coingecko'
import { Zerion } from './zerion'
import { Zrx } from './zrx'
import { Portals } from './portals'
import { Fynd } from './fynd'
import { Kyber } from './kyber'
import { Symbiosis } from './symbiosis'
import { Across } from './across'
import { Rift } from './rift'
import { MarketDataConnectionHandler } from './marketData'
import { CoincapWebsocketClient } from './coincap'
import { Ofac } from './ofac'
import { TokenMetadata } from './tokenMetadata'
import { Rfox } from './rfox'
import { Onramper, onramperCors } from './onramper'
import { Banxa, banxaCors } from './banxa'

const PORT = process.env.PORT ?? 3000
const COINCAP_API_KEY = process.env.COINCAP_API_KEY

export const logger = new Logger({
  namespace: ['unchained', 'proxy', 'api'],
  level: process.env.LOG_LEVEL,
})

export const ofac = new Ofac({ logger })

const main = async () => {
  await ofac.initialize()

  const app = express()

  // must be set before the first app.use, since express reads it when it creates the router
  app.set('case sensitive routing', true)

  app.use('/api/v1/onramper/sign', onramperCors)
  app.use('/api/v1/banxa', banxaCors)

  app.use(...middleware.common())

  app.get('/health', async (_, res) => res.json({ status: 'ok' }))

  const options: swaggerUi.SwaggerUiOptions = {
    customCss: '.swagger-ui .topbar { display: none }',
    customSiteTitle: 'ShapeShift Proxy API Docs',
    customfavIcon: '/public/favi-blue.png',
    swaggerUrl: '/swagger.json',
  }

  app.use('/public', express.static(join(__dirname, '../../../../../../coinstacks/common/api/public/')))
  app.use('/swagger.json', express.static(join(__dirname, './swagger.json')))
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(undefined, options))

  RegisterRoutes(app)

  const coingecko = new CoinGecko(logger)
  app.get(
    [
      '/api/v1/markets/coins/list',
      '/api/v1/markets/coins/list/new',
      '/api/v1/markets/coins/markets',
      '/api/v1/markets/coins/top_gainers_losers',
      '/api/v1/markets/search/trending',
      '/api/v1/markets/simple/price',
      '/api/v1/markets/coins/:id([a-z0-9_-]+)',
      '/api/v1/markets/coins/:id([a-z0-9_-]+)/market_chart/range',
      '/api/v1/markets/coins/:platform([A-Za-z0-9_-]+)/contract/:address([A-Za-z0-9][A-Za-z0-9._:-]{0,255})',
      '/api/v1/markets/coins/:platform([A-Za-z0-9_-]+)/contract/:address([A-Za-z0-9][A-Za-z0-9._:-]{0,255})/market_chart/range',
    ],
    coingecko.handler.bind(coingecko)
  )

  const zerion = new Zerion(logger)
  app.get(
    [
      '/api/v1/zerion/fungibles',
      '/api/v1/zerion/fungibles/:id([A-Za-z0-9_-]+)/charts/:period(hour|day|week|month|3months|6months|year|5years|max)',
    ],
    zerion.handler.bind(zerion)
  )

  const zrx = new Zrx(logger)
  app.get(['/api/v1/zrx/swap/permit2/price', '/api/v1/zrx/swap/permit2/quote'], zrx.handler.bind(zrx))

  const portals = new Portals(logger)
  app.get(
    [
      '/api/v1/portals/v2/platforms',
      '/api/v1/portals/v2/tokens',
      '/api/v1/portals/v2/tokens/history',
      '/api/v1/portals/v2/account',
      '/api/v1/portals/v2/portal',
      '/api/v1/portals/v2/portal/estimate',
    ],
    portals.handler.bind(portals)
  )

  const fynd = new Fynd(logger)
  app.post('/api/v1/fynd/:chain([a-z0-9-]+)/quote', fynd.handler.bind(fynd))

  const kyber = new Kyber(logger)
  app.get('/api/v1/kyber/:chain([a-z0-9-]+)/api/v1/routes', kyber.handler.bind(kyber))
  app.post('/api/v1/kyber/:chain([a-z0-9-]+)/api/v1/route/build', kyber.handler.bind(kyber))

  const symbiosis = new Symbiosis(logger)
  app.post(['/api/v1/symbiosis/v2/quote', '/api/v1/symbiosis/v2/swap'], symbiosis.handler.bind(symbiosis))
  app.get(
    '/api/v1/symbiosis/v2/tx/:chainId([0-9]+)/:txHash(0x[0-9a-fA-F]{64}|[0-9a-fA-F]{64})',
    symbiosis.handler.bind(symbiosis)
  )

  const across = new Across(logger)
  app.post(
    ['/api/v1/across/v1/quotes', '/api/v1/across/v1/quotes/:orderId(0x[0-9a-fA-F]{64})/executions'],
    across.handler.bind(across)
  )
  app.get('/api/v1/across/v1/transfers/:orderId(0x[0-9a-fA-F]{64})', across.handler.bind(across))

  const rift = new Rift(logger)
  app.post(['/api/v1/rift/quote', '/api/v1/rift/order'], rift.handler.bind(rift))
  app.get(
    '/api/v1/rift/order/:orderId([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})',
    rift.handler.bind(rift)
  )

  const tokenMetadata = new TokenMetadata()
  app.get('/api/v1/tokens/metadata', tokenMetadata.handler.bind(tokenMetadata))

  const rfox = new Rfox(logger)
  app.get('/api/v1/rfox/metadata', rfox.metadataHandler.bind(rfox))
  app.get('/api/v1/rfox/closing-block/:chainId', rfox.closingBlockHandler.bind(rfox))
  app.get('/api/v1/rfox/epochs/:address', rfox.epochsHandler.bind(rfox))

  const onramper = new Onramper(logger)
  app.post('/api/v1/onramper/sign', onramper.handler.bind(onramper))

  const banxa = new Banxa(logger)
  app.get('/api/v1/banxa/quotes/:action(buy|sell)', banxa.quoteHandler.bind(banxa))
  app.post('/api/v1/banxa/orders/:action(buy|sell)', banxa.orderHandler.bind(banxa))

  // redirect any unmatched routes to docs
  app.get('/', async (_, res) => {
    res.redirect('/docs')
  })

  app.use(middleware.errorHandler, middleware.notFoundHandler)

  const server = app.listen(PORT, () => logger.info('Server started'))

  const coincap = new CoincapWebsocketClient(`wss://wss.coincap.io/prices?assets=ALL&apiKey=${COINCAP_API_KEY}`, {
    logger,
  })

  const wsServer = createWebsocketServer(server)

  wsServer.on('connection', (connection) => {
    MarketDataConnectionHandler.start(connection, coincap, logger)
  })
}

main()
