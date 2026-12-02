import { Logger } from '@shapeshiftoss/logger'
import { v4 } from 'uuid'
import WebSocket from 'ws'

export interface RequestPayload {
  subscriptionId: string
  method: 'subscribe' | 'unsubscribe' | 'ping'
  data?: unknown
}

export interface ErrorResponse {
  subscriptionId: string
  type: 'error'
  message: string
}

export interface MessageResponse extends Record<string, unknown> {
  data: unknown
}

export abstract class BaseConnectionHandler {
  public readonly clientId: string

  protected readonly websocket: WebSocket
  private readonly logger: Logger
  private readonly pingIntervalMs = 10000
  private readonly maxBufferedBytes = 1024 * 1024

  private pingTimeout?: NodeJS.Timeout
  private closed = false
  protected subscriptionIds = new Set<string>()

  abstract onSubscribe(subscriptionId: string, data?: unknown): void
  abstract onUnsubscribe(subscriptionId: string, data?: unknown): void
  abstract onClose(): void

  constructor(websocket: WebSocket, logger: Logger) {
    this.clientId = v4()
    this.logger = logger.child({ namespace: ['websocket'] })

    this.pingTimeout = undefined
    this.websocket = websocket
    this.websocket.ping()
    this.heartbeat()

    const pingInterval = setInterval(() => {
      this.websocket.ping()
    }, this.pingIntervalMs)

    this.websocket.onerror = (error) => {
      this.logger.error({ clientId: this.clientId, error, fn: 'ws.onerror' }, 'websocket error')
      this.close(pingInterval)
    }
    this.websocket.onclose = ({ code, reason }) => {
      this.logger.debug({ clientId: this.clientId, code, reason, fn: 'ws.close' }, 'websocket closed')
      this.close(pingInterval)
    }
    this.websocket.on('pong', () => this.heartbeat())
    this.websocket.on('ping', () => this.websocket.pong())
    this.websocket.onmessage = (event) => this.onMessage(event)
  }

  private heartbeat(): void {
    if (this.pingTimeout) {
      clearTimeout(this.pingTimeout)
    }

    this.pingTimeout = setTimeout(() => {
      this.logger.debug({ clientId: this.clientId, fn: 'pingTimeout' }, 'heartbeat failed')
      this.websocket.terminate()
    }, this.pingIntervalMs + 1000)
  }

  protected sendError(message: string, subscriptionId: string): void {
    this.send({ subscriptionId, type: 'error', message } as ErrorResponse)
  }

  private onMessage(event: WebSocket.MessageEvent): void {
    try {
      const payload: RequestPayload = JSON.parse(event.data.toString())

      switch (payload.method) {
        // browsers do not support ping/pong frame, handle message instead
        case 'ping': {
          this.send('pong')
          return
        }
        case 'subscribe':
          this.onSubscribe(payload.subscriptionId, payload.data)
          return
        case 'unsubscribe':
          this.onUnsubscribe(payload.subscriptionId, payload.data)
          return
      }
    } catch (err) {
      this.logger.error(err, { clientId: this.clientId, fn: 'onMessage', event }, 'Error processing message')
    }
  }

  private close(interval: NodeJS.Timeout): void {
    // both the error and close events call this, so only clean up once
    if (this.closed) return
    this.closed = true

    this.pingTimeout && clearTimeout(this.pingTimeout)
    clearInterval(interval)

    // runs inside a websocket event listener, so an uncaught error here would crash the process
    try {
      this.onClose()
    } catch (err) {
      this.logger.error(err, { clientId: this.clientId, fn: 'close' }, 'Error closing connection')
    } finally {
      this.subscriptionIds.clear()
    }
  }

  publish(subscriptionId: string, payload: { data: unknown } & Record<string, unknown>): void {
    this.send({ ...payload, subscriptionId })
  }

  private send(data: string | object): void {
    if (this.websocket.readyState !== WebSocket.OPEN) return

    if (this.websocket.bufferedAmount > this.maxBufferedBytes) {
      this.logger.warn({ clientId: this.clientId, fn: 'send' }, 'terminating slow client')
      this.websocket.terminate()
      return
    }

    try {
      this.websocket.send(typeof data === 'string' ? data : JSON.stringify(data))
    } catch (err) {
      this.logger.error(err, { clientId: this.clientId, fn: 'send' }, 'failed to send message')
    }
  }
}
