import { IncomingMessage, Server as HttpServer } from 'http'
import ipaddr from 'ipaddr.js'
import { Logger } from '@shapeshiftoss/logger'
import { AddressSubscriptionClient, BaseConnectionHandler } from '@shapeshiftoss/websocket'
import WebSocket, { Server } from 'ws'
import { Registry, SubscriptionLimitError } from './registry'
import { getClientIp } from './utils'

// max client message size (ws default is 100 MiB)
const WS_MAX_PAYLOAD = 512 * 1024

const MAX_CONNECTIONS_PER_IP = 16
const MAX_SUBSCRIPTION_ID_LENGTH = 128

// groups ipv6 clients by /64, since a single host is typically assigned a whole /64
const ipKey = (req: IncomingMessage): string => {
  const ip = getClientIp(req)
  if (!ipaddr.isValid(ip)) return ip

  const addr = ipaddr.process(ip)
  if (addr.kind() === 'ipv4') return addr.toString()

  return (addr as ipaddr.IPv6).parts
    .slice(0, 4)
    .map((part) => part.toString(16))
    .join(':')
}

export const createWebsocketServer = (server: HttpServer): Server => {
  const connectionsByIp = new Map<string, number>()

  const wsServer = new Server({
    server,
    maxPayload: WS_MAX_PAYLOAD,
    verifyClient: ({ req }, done) => {
      // refuse the upgrade once this ip is at its connection limit
      if ((connectionsByIp.get(ipKey(req)) ?? 0) >= MAX_CONNECTIONS_PER_IP) {
        return done(false, 429, 'too many connections from this ip')
      }

      done(true)
    },
  })

  wsServer.on('connection', (websocket, req) => {
    const key = ipKey(req)

    // counted here instead of verifyClient, since an upgrade can still abort after verifying
    connectionsByIp.set(key, (connectionsByIp.get(key) ?? 0) + 1)

    websocket.once('close', () => {
      const remaining = (connectionsByIp.get(key) ?? 1) - 1
      if (remaining) connectionsByIp.set(key, remaining)
      else connectionsByIp.delete(key)
    })
  })

  return wsServer
}

export type Topics = 'txs'

export interface TxsTopicData {
  topic: 'txs'
  addresses: Array<string>
}

export interface Methods {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  subscribe: (subscriptionId: string, data?: any) => void
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  unsubscribe: (subscriptionId: string, data?: any) => void
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isTxsTopicData(data: any): data is TxsTopicData {
  return (
    data &&
    typeof data === 'object' &&
    data.topic === 'txs' &&
    Array.isArray(data.addresses) &&
    data.addresses.every((address: unknown) => typeof address === 'string')
  )
}

export class ConnectionHandler extends BaseConnectionHandler {
  private readonly registry: Registry
  private readonly client: AddressSubscriptionClient
  private readonly routes: Record<Topics, Methods>

  private constructor(websocket: WebSocket, registry: Registry, client: AddressSubscriptionClient, logger: Logger) {
    super(websocket, logger)

    this.registry = registry
    this.client = client
    this.routes = {
      txs: {
        subscribe: (subscriptionId: string, data?: TxsTopicData) => this.handleSubscribeTxs(subscriptionId, data),
        unsubscribe: (subscriptionId: string, data?: TxsTopicData) => this.handleUnsubscribeTxs(subscriptionId, data),
      },
    }
  }

  static start(websocket: WebSocket, registry: Registry, client: AddressSubscriptionClient, logger: Logger): void {
    new ConnectionHandler(websocket, registry, client, logger)
  }

  onSubscribe(subscriptionId: string, data?: unknown): void {
    if (!isTxsTopicData(data)) {
      this.sendError(`no topic specified for subscribe`, subscriptionId)
      return
    }

    const route = this.routes[data.topic]

    if (!route || typeof route.subscribe !== 'function') {
      this.sendError(`subscribe method not implemented for topic: ${data.topic}`, subscriptionId)
      return
    }

    route.subscribe(subscriptionId, data)
  }

  onUnsubscribe(subscriptionId: string, data?: unknown): void {
    if (!isTxsTopicData(data)) {
      this.sendError(`no topic specified for unsubscribe`, subscriptionId)
      return
    }

    const route = this.routes[data.topic]

    if (!route || typeof route.unsubscribe !== 'function') {
      this.sendError(`unsubscribe method not implemented for topic: ${data.topic}`, subscriptionId)
      return
    }

    route.unsubscribe(subscriptionId, data)
  }

  onClose(): void {
    this.handleUnsubscribeTxs('')
  }

  private handleSubscribeTxs(subscriptionId: string, data?: TxsTopicData): void {
    if (!subscriptionId || typeof subscriptionId !== 'string') {
      this.sendError('subscriptionId required', subscriptionId)
      return
    }

    if (subscriptionId.length > MAX_SUBSCRIPTION_ID_LENGTH) {
      this.sendError(`subscriptionId length max ${MAX_SUBSCRIPTION_ID_LENGTH}`, subscriptionId)
      return
    }

    if (!data?.addresses?.length) {
      this.sendError('addresses required', subscriptionId)
      return
    }

    let result: ReturnType<Registry['subscribe']>
    try {
      result = this.registry.subscribe(this.clientId, subscriptionId, this, data.addresses)
    } catch (err) {
      this.sendError(err instanceof SubscriptionLimitError ? err.message : 'invalid address', subscriptionId)
      return
    }

    const { subscribedAddresses, invalidCount } = result

    if (invalidCount) this.sendError(`invalid addresses ignored: ${invalidCount}`, subscriptionId)

    // only addresses new to the registry are returned, so empty means the upstream address list is unchanged
    if (subscribedAddresses.length) this.client.subscribeAddresses(this.registry.getAddresses(), subscribedAddresses)
  }

  private handleUnsubscribeTxs(subscriptionId: string, data?: TxsTopicData): void {
    // without a subscriptionId every subscription is removed entirely
    const addresses = subscriptionId ? data?.addresses ?? [] : []
    const unsubscribedAddresses = this.registry.unsubscribe(this.clientId, subscriptionId, addresses)

    if (unsubscribedAddresses.length) {
      this.client.unsubscribeAddresses(this.registry.getAddresses(), unsubscribedAddresses)
    }
  }
}
