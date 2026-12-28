import type { IncomingMessage, ServerResponse } from 'node:http'

import { sendError, sendJson } from './responses.js'

import type { AuthorizationService } from '../authorization/authorization-service.js'
import { parseChannel } from '../channel/channel.js'
import type { ApiConfiguration } from '../configuration/emulator-configuration.js'
import type { Logger } from '../logging/logger.js'
import {
	MAXIMUM_EVENT_BYTES,
	MAXIMUM_EVENTS_PER_PUBLISH,
	publishEvents,
} from '../publish/event-publisher.js'
import type { SubscriptionRegistry } from '../realtime/subscription-registry.js'

/** A body bigger than a full batch and its envelope is refused unread. */
const MAXIMUM_BODY_BYTES = MAXIMUM_EVENTS_PER_PUBLISH * MAXIMUM_EVENT_BYTES * 2

export type PublishHandlerContext = {
	authorizationService: AuthorizationService
	registry: SubscriptionRegistry
	logger: Logger
}

function readBody(request: IncomingMessage): Promise<Buffer | null> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = []
		let size = 0
		let tooLarge = false

		request.on('data', (chunk: Buffer) => {
			size += chunk.length

			if (size > MAXIMUM_BODY_BYTES) {
				tooLarge = true
				chunks.length = 0

				return
			}

			if (!tooLarge) {
				chunks.push(chunk)
			}
		})
		request.on('end', () => resolve(tooLarge ? null : Buffer.concat(chunks)))
		request.on('error', reject)
	})
}

/**
 * `POST /event`: `{ channel, events: ['<JSON>', …] }` (1 to 5 events), the
 * channel's namespace declared, the credentials one of its publish modes
 * accepts. Answers AppSync's `200 { failed, successful }` and broadcasts the
 * successful events; refusals carry AppSync's error envelope.
 */
export async function handlePublish(
	request: IncomingMessage,
	response: ServerResponse,
	api: ApiConfiguration,
	context: PublishHandlerContext,
): Promise<void> {
	const url = new URL(request.url ?? '/', 'http://localhost')
	const reject = (
		status: number,
		errorType: string,
		message: string | undefined,
		reason: string,
		channel?: unknown,
		options?: {
			messageFirst?: boolean
		},
	) => {
		context.logger.log('publish_denied', {
			apiId: api.apiId,
			channel: channel ?? null,
			errorType,
			reason,
			status,
			transport: 'http',
		})
		sendError(response, status, errorType, message, options)
	}
	const body = await readBody(request)

	if (body === null) {
		reject(
			400,
			'BadRequestException',
			'Request body too large',
			'body_too_large',
		)

		return
	}

	let input: {
		channel?: unknown
		events?: unknown
	}

	try {
		input = JSON.parse(body.toString('utf8'))

		if (!input || typeof input !== 'object' || Array.isArray(input)) {
			throw new Error('not an object')
		}
	} catch {
		reject(
			400,
			'SerializationException',
			'Unable to parse request body',
			'body_not_json',
			undefined,
			{
				messageFirst: true,
			},
		)

		return
	}

	if (input.channel === undefined || input.channel === null) {
		reject(400, 'BadRequestException', 'Missing channel', 'missing_channel')

		return
	}

	if (input.events === undefined || input.events === null) {
		reject(
			400,
			'BadRequestException',
			'Missing events',
			'missing_events',
			input.channel,
		)

		return
	}

	if (!Array.isArray(input.events)) {
		reject(
			400,
			'SerializationException',
			'Expected list or null',
			'events_not_a_list',
			input.channel,
			{
				messageFirst: true,
			},
		)

		return
	}

	if (!input.events.every((event) => typeof event === 'string')) {
		reject(
			400,
			'SerializationException',
			'Start of structure or map found where not expected.',
			'event_not_a_string',
			input.channel,
			{
				messageFirst: true,
			},
		)

		return
	}

	const channel = parseChannel(input.channel, {
		allowWildcard: false,
	})

	if (!channel) {
		reject(
			400,
			'BadRequestException',
			'Invalid Channel Format',
			'invalid_channel',
			input.channel,
		)

		return
	}

	if (input.events.length === 0) {
		reject(
			400,
			'BadRequestException',
			'Missing events',
			'no_events',
			channel.path,
		)

		return
	}

	if (input.events.length > MAXIMUM_EVENTS_PER_PUBLISH) {
		reject(
			400,
			'BadRequestException',
			'Input exceeded 5 event limit',
			'too_many_events',
			channel.path,
		)

		return
	}

	if (
		!api.channelNamespaces.some(
			(namespace) => namespace.name === channel.namespace,
		)
	) {
		reject(
			401,
			'UnauthorizedException',
			undefined,
			`unknown_namespace ${channel.namespace}`,
			channel.path,
		)

		return
	}

	const decision = await context.authorizationService.authorize({
		api,
		channel,
		headers: request.headers,
		operation: 'EVENT_PUBLISH',
		signedRequest: {
			body,
			method: request.method ?? 'POST',
			path: url.pathname,
			query: url.searchParams,
		},
	})

	if (!decision.authorized) {
		reject(
			decision.status,
			decision.errorType,
			decision.message,
			decision.reason,
			channel.path,
		)

		return
	}

	const events = input.events as string[]
	const outcome = publishEvents(context.registry, api.apiId, channel, events)

	context.logger.log('publish', {
		apiId: api.apiId,
		channel: channel.path,
		events: events.length,
		failed: outcome.failed.length,
		mode: decision.mode,
		reached: outcome.reached,
		transport: 'http',
	})
	sendJson(response, 200, {
		failed: outcome.failed,
		successful: outcome.successful,
	})
}
