import { normalizeAddress } from '@shapeshiftoss/address-validation'
import { Logger } from '@shapeshiftoss/logger'
import { ConnectionHandler } from './websocket'

export type AddressFormatter = (address: string) => string
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BlockHandler<T = any, T2 = Array<unknown>> = (block: T) => Promise<{ txs: T2 }>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TransactionHandler<T = any, T2 = unknown> = (tx: T) => Promise<{ addresses: Array<string>; tx: T2 }>

const isTxWithAddresses = (tx: unknown): tx is { addresses: Array<string>; tx: unknown } => {
  return 'addresses' in (tx as { addresses: string; tx: unknown })
}

export interface RegistryArgs {
  chainId: string
  blockHandler?: BlockHandler
  transactionHandler: TransactionHandler
}

const MAX_SUBSCRIPTIONS_PER_CONNECTION = 250
const MAX_ADDRESSES_PER_CONNECTION = 10000
const MAX_ADDRESS_LENGTH = 128

export class SubscriptionLimitError extends Error {}

/**
 * The registry keeps track of all client websocket connections and their associated addresses that have been registered.
 * Upon receiving new block or transaction messages from the server side websocket connection to the node,
 * unchained transaction payloads will be sent to any clients that have an address registered that was found in the transaction.
 */
export class Registry {
  // must be Maps: plain objects already have keys like "constructor", and subscribing to one crashed the server
  private clients = new Map<string, Map<string, Set<string>>>() // clientId to subscriptionId to addresses
  private addresses = new Map<string, Map<string, ConnectionHandler>>()

  private chainId: string
  private handleBlock?: BlockHandler
  private handleTransaction: TransactionHandler

  private logger = new Logger({ namespace: ['unchained', 'common', 'api', 'registry'], level: process.env.LOG_LEVEL })

  constructor(args: RegistryArgs) {
    this.chainId = args.chainId
    this.handleBlock = args.blockHandler
    this.handleTransaction = args.transactionHandler
  }

  private static toId(clientId: string, subscriptionId: string): string {
    return `${clientId}:${subscriptionId}`
  }

  private static fromId(id: string): { clientId: string; subscriptionId: string } {
    const separator = id.indexOf(':')
    return { clientId: id.slice(0, separator), subscriptionId: id.slice(separator + 1) }
  }

  getAddresses(): Array<string> {
    return Array.from(this.addresses.keys())
  }

  private toValidAddress(address: string): string | undefined {
    try {
      return normalizeAddress(this.chainId, address)
    } catch (err) {
      return
    }
  }

  /**
   * Subscribe to new pending/confirmed transactions for addresses by clientId
   *
   * @param clientId unique client uuid
   * @param subscriptionId unique identifier for a set of addresses
   * @param connection websocket client connection
   * @param addresses list of addresses to subscribe to (invalid addresses are ignored)
   * @throws SubscriptionLimitError if any limit is exceeded, registering nothing
   */
  subscribe(
    clientId: string,
    subscriptionId: string,
    connection: ConnectionHandler,
    addresses: Array<string>
  ): { subscribedAddresses: Array<string>; invalidCount: number } {
    const id = Registry.toId(clientId, subscriptionId)

    const subscriptions = this.clients.get(clientId) ?? new Map<string, Set<string>>()
    const existing = subscriptions.get(subscriptionId)

    if (!existing && subscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
      throw new SubscriptionLimitError(`subscriptions max ${MAX_SUBSCRIPTIONS_PER_CONNECTION}`)
    }

    const subscription = existing ?? new Set<string>()

    let connectionAddresses = 0
    for (const s of subscriptions.values()) connectionAddresses += s.size

    const newAddresses = new Set<string>()
    let invalidCount = 0

    for (const address of addresses) {
      if (address.length > MAX_ADDRESS_LENGTH) {
        throw new SubscriptionLimitError(`address length max ${MAX_ADDRESS_LENGTH}`)
      }

      const validAddress = this.toValidAddress(address)
      if (!validAddress) {
        invalidCount++
        continue
      }

      if (subscription.has(validAddress) || newAddresses.has(validAddress)) continue

      newAddresses.add(validAddress)

      if (connectionAddresses + newAddresses.size > MAX_ADDRESSES_PER_CONNECTION) {
        throw new SubscriptionLimitError(`addresses per connection max ${MAX_ADDRESSES_PER_CONNECTION}`)
      }
    }

    if (invalidCount === addresses.length) return { subscribedAddresses: [], invalidCount }

    this.clients.set(clientId, subscriptions)
    subscriptions.set(subscriptionId, subscription)

    const subscribedAddresses: Array<string> = []

    newAddresses.forEach((address) => {
      let connections = this.addresses.get(address)
      if (!connections) {
        connections = new Map<string, ConnectionHandler>()
        this.addresses.set(address, connections)
        subscribedAddresses.push(address)
      }

      subscription.add(address)
      connections.set(id, connection)
    })

    return { subscribedAddresses, invalidCount }
  }

  /**
   * Unsubscribe from new pending/confirmed transactions for addresses by clientId
   *
   * @param clientId unique client uuid
   * @param subscriptionId unique identifier for a set of addresses (empty string will unsubscribe from every subscription of the client)
   * @param addresses list of addresses to unsubscribe (empty array will unsubscribe from all currently registered addresses)
   */
  unsubscribe(clientId: string, subscriptionId: string, addresses: Array<string>): Array<string> {
    if (subscriptionId) return this.unsubscribeSubscription(clientId, subscriptionId, addresses)

    const unsubscribedAddresses: Array<string> = []
    for (const id of this.clients.get(clientId)?.keys() ?? []) {
      unsubscribedAddresses.push(...this.unsubscribeSubscription(clientId, id, addresses))
    }

    return unsubscribedAddresses
  }

  private unsubscribeSubscription(clientId: string, subscriptionId: string, addresses: Array<string>): Array<string> {
    const id = Registry.toId(clientId, subscriptionId)

    const subscriptions = this.clients.get(clientId)
    const subscription = subscriptions?.get(subscriptionId)
    if (!subscriptions || !subscription) return []

    const unsubscribedAddresses: Array<string> = []

    const unregister = (address: string) => {
      // unregister address from client
      subscription.delete(address)

      const connections = this.addresses.get(address)
      if (connections) {
        // unregister client from address
        connections.delete(id)

        // delete address from registry if no clients are registered anymore
        if (!connections.size) {
          this.addresses.delete(address)
          unsubscribedAddresses.push(address)
        }
      }
    }

    if (!addresses.length) {
      for (const address of subscription) {
        unregister(address)
      }
    } else {
      for (const address of addresses) {
        const validAddress = this.toValidAddress(address)
        if (validAddress) unregister(validAddress)
      }
    }

    // delete subscription, then client, from registry if no addresses are registered anymore
    if (!subscription.size) subscriptions.delete(subscriptionId)
    if (!subscriptions.size) this.clients.delete(clientId)

    return unsubscribedAddresses
  }

  async onBlock(msg: unknown): Promise<void> {
    if (!this.handleBlock) return
    if (!this.clients.size) return

    try {
      const { txs } = await this.handleBlock(msg)

      txs.forEach((tx: unknown) => {
        if (isTxWithAddresses(tx)) {
          this.publishTransaction(tx.addresses, tx.tx)
        } else {
          this.onTransaction(tx)
        }
      })
    } catch (err) {
      this.logger.error(err, 'failed to handle block')
    }
  }

  async onTransaction(msg: unknown): Promise<void> {
    if (!this.clients.size) return

    try {
      const { addresses, tx } = await this.handleTransaction(msg)
      this.publishTransaction(addresses, tx)
    } catch (err) {
      this.logger.error(err, 'failed to handle transaction')
    }
  }

  private publishTransaction(addresses: string[], tx: unknown) {
    addresses.forEach((txAddress) => {
      const address = this.toValidAddress(txAddress)
      if (!address) return

      const connections = this.addresses.get(address)
      if (!connections) return

      for (const [id, connection] of connections.entries()) {
        const { subscriptionId } = Registry.fromId(id)
        connection.publish(subscriptionId, { address, data: tx })
      }
    })
  }
}
