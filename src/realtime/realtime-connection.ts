import type { RawData, WebSocket } from 'ws'

import type {
	Subscription,
	SubscriptionRegistry,
} from './subscription-registry.js'

import {
	type AuthorizationDecision,
	type AuthorizationService,
	NOT_AUTHORIZED_MESSAGE,
} from '../authorization/authorization-service.js'
import { parseChannel } from '../channel/channel.js'
import type {
	ApiConfiguration,
	EmulatorConfiguration,
} from '../configuration/emulator-configuration.js'
import type { Logger } from '../logging/logger.js'
import {
	MAXIMUM_EVENTS_PER_PUBLISH,
	publishEvents,
} from '../publish/event-publisher.js'

/** The id of a subscribe or publish, as the protocol page writes it. */
const OPERATION_ID_PATTERN = /^[a-zA-Z0-9-_+]{1,128}$/

/** How long a refused connection waits for a first message before it closes. */
const DENIED_CONNECTION_GRACE_MILLISECONDS = 5_000

type ErrorEntry = {
	errorType: string
	message: string
}

type ClientMessage = {
	type?: unknown
	id?: unknown
	channel?: unknown
	events?: unknown
	authorization?: unknown
}

export type RealtimeConnectionContext = {
	configuration: EmulatorConfiguration
	authorizationService: AuthorizationService
	registry: SubscriptionRegistry
	logger: Logger
}

function authorizationHeaders(value: unknown): Record<string, string> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return {}
	}

	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>).filter(
			(
				entry,
			): entry is [
				string,
				string,
			] => typeof entry[1] === 'string',
		),
	)
}

/**
 * One WebSocket of `/event/realtime`, after its connect was authorized (or,
 * with `CONNECTION_DENIAL=frame`, refused): `connection_init` →
 * `connection_ack`, `ka` every interval, `subscribe` / `unsubscribe` /
 * `publish` and their answers, `data` for each event a subscription hears.
 */
export class RealtimeConnection {
	private readonly _subscriptions = new Map<string, Subscription>()
	private readonly _pending = new Set<string>()
	private readonly _openedAt = Date.now()
	private _keepAlive: NodeJS.Timeout | undefined
	private _deadline: NodeJS.Timeout | undefined
	private _closed = false
	/** Messages are handled one after the other, in the order they came. */
	private _queue: Promise<void> = Promise.resolve()

	constructor(
		private readonly _socket: WebSocket,
		private readonly _api: ApiConfiguration,
		readonly connectionId: string,
		private readonly _connection: AuthorizationDecision,
		private readonly _context: RealtimeConnectionContext,
	) {
		_socket.on('message', (data) => {
			this._queue = this._queue
				.then(() => this._receive(data))
				.catch((error: unknown) => {
					this._context.logger.log('protocol_error', {
						apiId: this._api.apiId,
						connectionId: this.connectionId,
						reason: error instanceof Error ? error.message : String(error),
					})
				})
		})
		_socket.on('close', (code, reason) =>
			this._onClose(code, reason.toString()),
		)
		_socket.on('error', () => {
			// 'close' follows and cleans up.
		})

		if (!_connection.authorized) {
			this._deadline = setTimeout(
				() => this._refuse(),
				DENIED_CONNECTION_GRACE_MILLISECONDS,
			)
			this._deadline.unref()

			return
		}

		this._deadline = setTimeout(() => {
			this._socket.close(1000, 'Maximum connection duration reached')
		}, _context.configuration.realtime.maximumConnectionDurationMilliseconds)
		this._deadline.unref()
	}

	/** Hands one event to a subscription of this socket. */
	deliver(subscriptionId: string, event: string): void {
		this._send({
			event:
				this._context.configuration.realtime.dataEventFormat === 'array'
					? [
							event,
						]
					: event,
			id: subscriptionId,
			type: 'data',
		})
	}

	private _send(frame: Record<string, unknown>): void {
		if (this._closed || this._socket.readyState !== this._socket.OPEN) {
			return
		}

		this._socket.send(JSON.stringify(frame))
	}

	private _startKeepAlive(): void {
		if (this._keepAlive) {
			return
		}

		this._keepAlive = setInterval(() => {
			this._send({
				type: 'ka',
			})
		}, this._context.configuration.realtime.keepAliveIntervalMilliseconds)
		this._keepAlive.unref()
	}

	/** A refused connect: `connection_error`, then the socket closes. */
	private _refuse(): void {
		if (this._closed) {
			return
		}

		const decision = this._connection

		this._send({
			errors: [
				{
					errorType: decision.authorized
						? 'UnauthorizedException'
						: decision.errorType,
					message:
						(!decision.authorized && decision.message) ||
						NOT_AUTHORIZED_MESSAGE,
				},
			],
			type: 'connection_error',
		})
		this._socket.close(1008, 'Unauthorized')
	}

	private async _receive(data: RawData): Promise<void> {
		if (!this._connection.authorized) {
			this._refuse()

			return
		}

		let message: ClientMessage

		try {
			message = JSON.parse(data.toString()) as ClientMessage
		} catch {
			this._protocolError('BadRequestException', 'Message is not valid JSON')

			return
		}

		if (!message || typeof message !== 'object') {
			this._protocolError('BadRequestException', 'Message is not a JSON object')

			return
		}

		switch (message.type) {
			case 'connection_init':
				this._send({
					connectionTimeoutMs:
						this._context.configuration.realtime.connectionTimeoutMilliseconds,
					type: 'connection_ack',
				})
				this._startKeepAlive()

				return
			case 'subscribe':
				this._startKeepAlive()
				await this._subscribe(message)

				return
			case 'unsubscribe':
				this._unsubscribe(message)

				return
			case 'publish':
				this._startKeepAlive()
				await this._publish(message)

				return
			case 'ka':
				return
			default:
				this._protocolError(
					'UnsupportedOperation',
					`Operation ${JSON.stringify(message.type)} is not supported`,
				)
		}
	}

	private _protocolError(errorType: string, text: string): void {
		this._context.logger.log('protocol_error', {
			apiId: this._api.apiId,
			connectionId: this.connectionId,
			errorType,
			reason: text,
		})
		this._send({
			errors: [
				{
					errorType,
					message: text,
				},
			],
			type: 'error',
		})
	}

	private _answerError(
		type: 'publish_error' | 'subscribe_error' | 'unsubscribe_error',
		id: unknown,
		error: ErrorEntry,
	): void {
		this._send({
			errors: [
				error,
			],
			id: typeof id === 'string' ? id : null,
			type,
		})
	}

	private async _subscribe(message: ClientMessage): Promise<void> {
		const id = message.id
		const logFields = {
			apiId: this._api.apiId,
			channel: message.channel,
			connectionId: this.connectionId,
			subscriptionId: id,
		}
		const deny = (error: ErrorEntry, reason: string) => {
			this._context.logger.log('subscribe_denied', {
				...logFields,
				errorType: error.errorType,
				reason,
			})
			this._answerError('subscribe_error', id, error)
		}

		if (typeof id !== 'string' || !OPERATION_ID_PATTERN.test(id)) {
			deny(
				{
					errorType: 'BadRequestException',
					message: 'Invalid subscription id',
				},
				'invalid_id',
			)

			return
		}

		if (this._subscriptions.has(id) || this._pending.has(id)) {
			deny(
				{
					errorType: 'BadRequestException',
					message: `Subscription id ${id} is duplicated on this connection`,
				},
				'duplicated_id',
			)

			return
		}

		const channel = parseChannel(message.channel, {
			allowWildcard: true,
		})

		if (!channel) {
			deny(
				{
					errorType: 'BadRequestException',
					message: 'Invalid Channel Format',
				},
				'invalid_channel',
			)

			return
		}

		if (
			!this._api.channelNamespaces.some(
				(namespace) => namespace.name === channel.namespace,
			)
		) {
			deny(
				{
					errorType: 'UnauthorizedException',
					message: NOT_AUTHORIZED_MESSAGE,
				},
				`unknown_namespace ${channel.namespace}`,
			)

			return
		}

		this._pending.add(id)

		let decision: AuthorizationDecision

		try {
			decision = await this._context.authorizationService.authorize({
				api: this._api,
				channel,
				headers: authorizationHeaders(message.authorization),
				operation: 'EVENT_SUBSCRIBE',
				signedRequest: {
					body: JSON.stringify({
						channel: message.channel,
					}),
					method: 'POST',
					path: '/event',
				},
			})
		} finally {
			this._pending.delete(id)
		}

		if (this._closed) {
			return
		}

		if (!decision.authorized) {
			deny(
				{
					errorType: decision.errorType,
					message: decision.message ?? NOT_AUTHORIZED_MESSAGE,
				},
				decision.reason,
			)

			return
		}

		const subscription: Subscription = {
			apiId: this._api.apiId,
			channel,
			id,
			target: this,
		}

		this._send({
			id,
			type: 'subscribe_success',
		})
		this._subscriptions.set(id, subscription)
		this._context.registry.add(subscription)
		this._context.logger.log('subscribe', {
			...logFields,
			cached: decision.cached ?? false,
			channel: channel.path,
			handlerContext: decision.handlerContext ?? null,
			mode: decision.mode,
		})
	}

	private _unsubscribe(message: ClientMessage): void {
		const id = message.id
		const subscription =
			typeof id === 'string' ? this._subscriptions.get(id) : undefined

		if (!subscription) {
			this._context.logger.log('protocol_error', {
				apiId: this._api.apiId,
				connectionId: this.connectionId,
				reason: `unsubscribe of unknown id ${String(id)}`,
			})
			this._answerError('unsubscribe_error', id, {
				errorType: 'UnknownOperationError',
				message: `Unknown operation id ${String(id)}`,
			})

			return
		}

		this._subscriptions.delete(subscription.id)
		this._context.registry.remove(subscription)
		this._send({
			id: subscription.id,
			type: 'unsubscribe_success',
		})
		this._context.logger.log('unsubscribe', {
			apiId: this._api.apiId,
			channel: subscription.channel.path,
			connectionId: this.connectionId,
			subscriptionId: subscription.id,
		})
	}

	private async _publish(message: ClientMessage): Promise<void> {
		const id = message.id
		const logFields = {
			apiId: this._api.apiId,
			channel: message.channel,
			connectionId: this.connectionId,
			operationId: id,
			transport: 'websocket',
		}
		const deny = (error: ErrorEntry, reason: string) => {
			this._context.logger.log('publish_denied', {
				...logFields,
				errorType: error.errorType,
				reason,
			})
			this._answerError('publish_error', id, error)
		}

		if (typeof id !== 'string' || !OPERATION_ID_PATTERN.test(id)) {
			deny(
				{
					errorType: 'BadRequestException',
					message: 'Invalid publish id',
				},
				'invalid_id',
			)

			return
		}

		const channel = parseChannel(message.channel, {
			allowWildcard: false,
		})

		if (!channel) {
			deny(
				{
					errorType: 'BadRequestException',
					message: 'Invalid Channel Format',
				},
				'invalid_channel',
			)

			return
		}

		const events = message.events

		if (
			!Array.isArray(events) ||
			events.length === 0 ||
			!events.every((event) => typeof event === 'string')
		) {
			deny(
				{
					errorType: 'BadRequestException',
					message: 'Missing events',
				},
				'invalid_events',
			)

			return
		}

		if (events.length > MAXIMUM_EVENTS_PER_PUBLISH) {
			deny(
				{
					errorType: 'BadRequestException',
					message: 'Input exceeded 5 event limit',
				},
				'too_many_events',
			)

			return
		}

		if (
			!this._api.channelNamespaces.some(
				(namespace) => namespace.name === channel.namespace,
			)
		) {
			deny(
				{
					errorType: 'UnauthorizedException',
					message: NOT_AUTHORIZED_MESSAGE,
				},
				`unknown_namespace ${channel.namespace}`,
			)

			return
		}

		const decision = await this._context.authorizationService.authorize({
			api: this._api,
			channel,
			headers: authorizationHeaders(message.authorization),
			operation: 'EVENT_PUBLISH',
			signedRequest: {
				body: JSON.stringify({
					channel: message.channel,
					events,
				}),
				method: 'POST',
				path: '/event',
			},
		})

		if (this._closed) {
			return
		}

		if (!decision.authorized) {
			deny(
				{
					errorType: decision.errorType,
					message: decision.message ?? NOT_AUTHORIZED_MESSAGE,
				},
				decision.reason,
			)

			return
		}

		const outcome = publishEvents(
			this._context.registry,
			this._api.apiId,
			channel,
			events as string[],
		)

		this._send({
			failed: outcome.failed,
			id,
			successful: outcome.successful,
			type: 'publish_success',
		})
		this._context.logger.log('publish', {
			...logFields,
			channel: channel.path,
			events: events.length,
			failed: outcome.failed.length,
			mode: decision.mode,
			reached: outcome.reached,
		})
	}

	private _onClose(code: number, reason: string): void {
		if (this._closed) {
			return
		}

		this._closed = true
		clearInterval(this._keepAlive)
		clearTimeout(this._deadline)

		for (const subscription of this._subscriptions.values()) {
			this._context.registry.remove(subscription)
		}

		this._context.logger.log('disconnect', {
			apiId: this._api.apiId,
			code,
			connectionId: this.connectionId,
			durationMilliseconds: Date.now() - this._openedAt,
			reason,
			subscriptions: this._subscriptions.size,
		})
		this._subscriptions.clear()
	}
}
