import { Logger } from '@shapeshiftoss/logger'
import { AddressSubscriptionClient, Args, BaseWebsocketClient, Options, Subscription } from '@shapeshiftoss/websocket'
import WebSocket from 'ws'
import { Tx } from './models'
import { NewBlock, WebsocketRepsonse } from '.'

const logger = new Logger({ namespace: ['unchained', 'blockbook', 'websocket'], level: process.env.LOG_LEVEL })

// blockbook rejects a subscribeAddresses request with more addresses than this
const MAX_ADDRESSES_PER_CONNECTION = 1000
// keeps an empty connection as a spare until the others have room, so a subscribe at the boundary doesn't open a new one
const MIN_FREE_SLOTS_TO_REMOVE_CONNECTION = 100
const MAX_RECENT_BLOCK_HASHES = 10

type TransactionHandler = (data: Tx) => Promise<void>
type BlockHandler = (data: NewBlock) => Promise<void>

interface WebsocketArgs extends Omit<Args, 'logger'> {
  transactionHandler: TransactionHandler | Array<TransactionHandler>
  blockHandler: BlockHandler | Array<BlockHandler>
}

interface ConnectionHandlers {
  onBlock: (block: NewBlock) => void
  onTransaction: (tx: Tx) => void
}

class Connection extends BaseWebsocketClient {
  readonly addresses = new Set<string>()

  constructor(
    url: string,
    readonly id: number,
    private readonly handlers: ConnectionHandlers,
    opts?: Options
  ) {
    super(url, { logger: logger.child({ connection: id }) }, opts)
    super.connect()
  }

  protected onOpen(): void {
    const subscribeNewBlock: Subscription = { jsonrpc: '2.0', id: 'newBlock', method: 'subscribeNewBlock', params: {} }
    this.socket?.send(JSON.stringify(subscribeNewBlock))

    if (this.addresses.size) this.subscribeAddresses()
  }

  protected async onMessage(message: WebSocket.MessageEvent): Promise<void> {
    try {
      const res: WebsocketRepsonse = JSON.parse(message.data.toString())

      if (!res.data) return

      if ('error' in res.data) {
        this.logger.error({ fn: 'onMessage', id: res.id }, `blockbook error: ${res.data.error.message}`)
        return
      }

      switch (res.id) {
        case 'newBlock':
          if ('hash' in res.data) {
            super.reset()
            this.handlers.onBlock(res.data)
          }
          return
        case 'newTx':
          if ('tx' in res.data) {
            super.reset()
            this.handlers.onTransaction(res.data.tx)
          }
          return
      }
    } catch (err) {
      this.logger.error(err, `failed to handle message: ${JSON.stringify(message)}`)
    }
  }

  subscribeAddresses(): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return

    const subscribeAddresses: Subscription = {
      jsonrpc: '2.0',
      id: 'newTx',
      method: 'subscribeAddresses',
      params: { addresses: Array.from(this.addresses) },
    }

    try {
      this.socket.send(JSON.stringify(subscribeAddresses))
    } catch (err) {
      this.logger.debug(err, `failed to subscribe addresses: ${JSON.stringify(subscribeAddresses)}`)
    }
  }
}

export class WebsocketClient implements AddressSubscriptionClient {
  private readonly url: string
  private readonly opts?: Options
  private readonly transactionHandlers: Array<TransactionHandler>
  private readonly blockHandlers: Array<BlockHandler>

  private readonly connections: Array<Connection> = []
  private readonly recentBlockHashes = new Set<string>()
  private nextConnectionId = 0

  constructor(_url: string, args: WebsocketArgs, opts?: Options) {
    this.url = args.apiKey ? `${_url}/${args.apiKey}` : _url
    this.opts = opts
    this.transactionHandlers = [args.transactionHandler].flat()
    this.blockHandlers = [args.blockHandler].flat()

    this.addConnection()
  }

  subscribeAddresses(_currentAddresses: Array<string>, addressesToAdd: Array<string>): void {
    const changed = new Set<Connection>()

    for (const address of addressesToAdd) {
      if (this.findConnection(address)) continue

      const connection =
        this.connections.find((c) => c.addresses.size < MAX_ADDRESSES_PER_CONNECTION) ?? this.addConnection()

      connection.addresses.add(address)
      changed.add(connection)
    }

    changed.forEach((connection) => connection.subscribeAddresses())
  }

  unsubscribeAddresses(_currentAddresses: Array<string>, addressesToRemove: Array<string>): void {
    const changed = new Set<Connection>()

    for (const address of addressesToRemove) {
      const connection = this.findConnection(address)
      if (!connection) continue

      connection.addresses.delete(address)
      changed.add(connection)
    }

    for (const connection of this.connections.filter((c) => !c.addresses.size)) {
      if (this.freeSlots() - MAX_ADDRESSES_PER_CONNECTION < MIN_FREE_SLOTS_TO_REMOVE_CONNECTION) continue

      this.removeConnection(connection)
      changed.delete(connection)
    }

    changed.forEach((connection) => connection.subscribeAddresses())
  }

  private freeSlots(): number {
    return this.connections.reduce((free, c) => free + MAX_ADDRESSES_PER_CONNECTION - c.addresses.size, 0)
  }

  private findConnection(address: string): Connection | undefined {
    return this.connections.find((c) => c.addresses.has(address))
  }

  private addConnection(): Connection {
    const connection = new Connection(
      this.url,
      this.nextConnectionId++,
      {
        onBlock: (block) => this.onBlock(block),
        onTransaction: (tx) => this.onTransaction(tx),
      },
      this.opts
    )

    this.connections.push(connection)
    logger.info(
      { fn: 'addConnection', connection: connection.id, connections: this.connections.length },
      'connection added'
    )

    return connection
  }

  private removeConnection(connection: Connection): void {
    connection.disconnect()
    this.connections.splice(this.connections.indexOf(connection), 1)
    logger.info(
      { fn: 'removeConnection', connection: connection.id, connections: this.connections.length },
      'connection removed'
    )
  }

  private onBlock(block: NewBlock): void {
    if (this.recentBlockHashes.has(block.hash)) return

    this.recentBlockHashes.add(block.hash)
    if (this.recentBlockHashes.size > MAX_RECENT_BLOCK_HASHES) {
      this.recentBlockHashes.delete(this.recentBlockHashes.values().next().value as string)
    }

    logger.debug({ fn: 'onBlock' }, `block: ${block.height}`)
    this.blockHandlers.forEach((handleBlock) => handleBlock(block))
  }

  private onTransaction(tx: Tx): void {
    logger.debug({ fn: 'onTransaction' }, `tx: ${tx.txid}`)
    this.transactionHandlers.forEach((handleTransaction) => handleTransaction(tx))
  }
}
