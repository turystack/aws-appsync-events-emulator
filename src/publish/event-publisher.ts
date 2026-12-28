import { randomUUID } from 'node:crypto'

import type { Channel } from '../channel/channel.js'
import type { SubscriptionRegistry } from '../realtime/subscription-registry.js'

/** AppSync Events' ceiling on one publish's batch. */
export const MAXIMUM_EVENTS_PER_PUBLISH = 5

/** AppSync Events' ceiling on one event: 240 KB. */
export const MAXIMUM_EVENT_BYTES = 240 * 1024

export type PublishedEvent = {
	identifier: string
	index: number
}

export type FailedEvent = {
	identifier: string
	index: number
	code: number
	errorMessage: string
}

export type PublishOutcome = {
	successful: PublishedEvent[]
	failed: FailedEvent[]
	/** How many subscriptions heard the batch. */
	reached: number
}

/** Why an event of a batch is not broadcast; `undefined` when it is fine. */
function eventProblem(event: string): string | undefined {
	if (Buffer.byteLength(event, 'utf8') > MAXIMUM_EVENT_BYTES) {
		return 'Event exceeds the 240 KB limit'
	}

	try {
		JSON.parse(event)
	} catch {
		return 'Event is not a valid JSON value'
	}

	return undefined
}

/**
 * Broadcasts a validated batch: each event gets an identifier; one that is
 * no JSON or too big is listed under `failed`, the rest go out, in order,
 * to every matching subscription.
 */
export function publishEvents(
	registry: SubscriptionRegistry,
	apiId: string,
	channel: Channel,
	events: string[],
): PublishOutcome {
	const successful: PublishedEvent[] = []
	const failed: FailedEvent[] = []
	const broadcast: string[] = []

	events.forEach((event, index) => {
		const identifier = randomUUID()
		const problem = eventProblem(event)

		if (problem) {
			failed.push({
				code: 400,
				errorMessage: problem,
				identifier,
				index,
			})

			return
		}

		successful.push({
			identifier,
			index,
		})
		broadcast.push(event)
	})

	const reached =
		broadcast.length > 0 ? registry.publish(apiId, channel, broadcast) : 0

	return {
		failed,
		reached,
		successful,
	}
}
