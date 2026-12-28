import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

import { WebSocketServer } from 'ws'

import { RealtimeConnection } from './realtime-connection.js'
import type { SubscriptionRegistry } from './subscription-registry.js'

import type { AuthorizationService } from '../authorization/authorization-service.js'
import type { EmulatorConfiguration } from '../configuration/emulator-configuration.js'
import type { Logger } from '../logging/logger.js'
import type { ApiResolver } from '../routing/api-resolver.js'

/** The subprotocol every client offers. */
export const EVENT_WEBSOCKET_PROTOCOL = 'aws-appsync-event-ws'

/** The prefix of the subprotocol that carries the authorization. */
export const HEADER_PROTOCOL_PREFIX = 'header-'

/** The realtime path, on the realtime host or a custom domain. */
export const REALTIME_PATH = '/event/realtime'

/**
 * The headers a `header-<base64url(JSON)>` subprotocol carries; `null` when
 * it is no base64url JSON object of strings.
 */
export function decodeHeaderProtocol(
	protocol: string,
): Record<string, string> | null {
	if (!protocol.startsWith(HEADER_PROTOCOL_PREFIX)) {
		return null
	}

	const encoded = protocol.slice(HEADER_PROTOCOL_PREFIX.length)

	if (!/^[A-Za-z0-9_-]*$/.test(encoded)) {
		return null
	}

	try {
		const value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))

		if (
			!value ||
			typeof value !== 'object' ||
			Array.isArray(value) ||
			!Object.values(value).every((entry) => typeof entry === 'string')
		) {
			return null
		}

		return value as Record<string, string>
	} catch {
		return null
	}
}

/** The subprotocols a handshake offers, in order. */
export function offeredProtocols(request: IncomingMessage): string[] {
	return (request.headers['sec-websocket-protocol'] ?? '')
		.split(',')
		.map((protocol) => protocol.trim())
		.filter((protocol) => protocol !== '')
}

export type RealtimeGatewayContext = {
	configuration: EmulatorConfiguration
	authorizationService: AuthorizationService
	registry: SubscriptionRegistry
	resolver: ApiResolver
	logger: Logger
}

function refuseHandshake(
	socket: Duplex,
	status: number,
	statusText: string,
	body?: unknown,
): void {
	const text = body === undefined ? '' : JSON.stringify(body)

	socket.end(
		`HTTP/1.1 ${status} ${statusText}\r\nConnection: close\r\nContent-Type: application/json; charset=UTF-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
	)
}

/**
 * The WebSocket handshake of `/event/realtime`: the subprotocols
 * `aws-appsync-event-ws` and `header-<base64url(JSON)>`, the API from the
 * host, then `EVENT_CONNECT` through the connection's auth modes. A refused
 * connect opens and answers `connection_error` (`CONNECTION_DENIAL=frame`)
 * or is answered 401 (`http`).
 */
export class RealtimeGateway {
	private readonly _server = new WebSocketServer({
		handleProtocols: (protocols) =>
			protocols.has(EVENT_WEBSOCKET_PROTOCOL)
				? EVENT_WEBSOCKET_PROTOCOL
				: false,
		noServer: true,
	})

	constructor(private readonly _context: RealtimeGatewayContext) {}

	async handleUpgrade(
		request: IncomingMessage,
		socket: Duplex,
		head: Buffer,
	): Promise<void> {
		socket.on('error', () => {
			// A client that went away mid-handshake.
		})

		const { logger } = this._context
		const path = new URL(request.url ?? '/', 'http://localhost').pathname
		const connectionId = randomUUID()
		const reject = (status: number, statusText: string, reason: string) => {
			logger.log('connect_denied', {
				connectionId,
				host: request.headers.host ?? null,
				reason,
				status,
			})
			refuseHandshake(socket, status, statusText)
		}

		if (path !== REALTIME_PATH) {
			reject(404, 'Not Found', `path ${path} is not ${REALTIME_PATH}`)

			return
		}

		const protocols = offeredProtocols(request)

		if (!protocols.includes(EVENT_WEBSOCKET_PROTOCOL)) {
			reject(
				400,
				'Bad Request',
				`subprotocol ${EVENT_WEBSOCKET_PROTOCOL} not offered`,
			)

			return
		}

		const headerProtocol = protocols.find((protocol) =>
			protocol.startsWith(HEADER_PROTOCOL_PREFIX),
		)
		const headers = headerProtocol ? decodeHeaderProtocol(headerProtocol) : {}

		if (headers === null) {
			reject(
				400,
				'Bad Request',
				'header- subprotocol is no base64url JSON object',
			)

			return
		}

		const authorizationHost = Object.entries(headers).find(
			([name]) => name.toLowerCase() === 'host',
		)?.[1]
		const api = this._context.resolver.resolve(
			request.headers.host,
			authorizationHost,
		)

		if (!api) {
			reject(404, 'Not Found', 'no API for this host')

			return
		}

		const decision = await this._context.authorizationService.authorize({
			api,
			headers,
			operation: 'EVENT_CONNECT',
			signedRequest: {
				body: '{}',
				method: 'POST',
				path: '/event',
			},
		})

		if (!decision.authorized) {
			logger.log('connect_denied', {
				apiId: api.apiId,
				connectionId,
				denial: this._context.configuration.realtime.connectionDenial,
				errorType: decision.errorType,
				mode: decision.mode ?? null,
				reason: decision.reason,
			})

			if (this._context.configuration.realtime.connectionDenial === 'http') {
				refuseHandshake(socket, 401, 'Unauthorized', {
					errors: [
						{
							errorType: decision.errorType,
							message:
								decision.message ?? 'You are not authorized to make this call.',
						},
					],
				})

				return
			}
		} else {
			logger.log('connect', {
				apiId: api.apiId,
				cached: decision.cached ?? false,
				connectionId,
				handlerContext: decision.handlerContext ?? null,
				mode: decision.mode,
			})
		}

		this._server.handleUpgrade(request, socket, head, (webSocket) => {
			new RealtimeConnection(webSocket, api, connectionId, decision, {
				authorizationService: this._context.authorizationService,
				configuration: this._context.configuration,
				logger,
				registry: this._context.registry,
			})
		})
	}

	/** Closes every open socket. */
	close(): Promise<void> {
		for (const client of this._server.clients) {
			client.terminate()
		}

		return new Promise((resolve) => this._server.close(() => resolve()))
	}
}
