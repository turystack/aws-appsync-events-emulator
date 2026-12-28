import { type Channel, channelMatches } from '../channel/channel.js'

/** Where a subscription's events go. */
export type SubscriptionTarget = {
	deliver(subscriptionId: string, event: string): void
}

export type Subscription = {
	apiId: string
	id: string
	channel: Channel
	target: SubscriptionTarget
}

/** Every live subscription, by API: what a publish fans out to. */
export class SubscriptionRegistry {
	private readonly _byApi = new Map<string, Set<Subscription>>()

	add(subscription: Subscription): void {
		let subscriptions = this._byApi.get(subscription.apiId)

		if (!subscriptions) {
			subscriptions = new Set()
			this._byApi.set(subscription.apiId, subscriptions)
		}

		subscriptions.add(subscription)
	}

	remove(subscription: Subscription): void {
		this._byApi.get(subscription.apiId)?.delete(subscription)
	}

	/**
	 * Hands each event, in order, to every subscription whose channel
	 * matches; returns how many subscriptions heard them.
	 */
	publish(apiId: string, channel: Channel, events: string[]): number {
		let reached = 0

		for (const subscription of this._byApi.get(apiId) ?? []) {
			if (!channelMatches(subscription.channel, channel)) {
				continue
			}

			reached += 1

			for (const event of events) {
				subscription.target.deliver(subscription.id, event)
			}
		}

		return reached
	}

	/** How many subscriptions an API has. */
	count(apiId?: string): number {
		if (apiId !== undefined) {
			return this._byApi.get(apiId)?.size ?? 0
		}

		let total = 0

		for (const subscriptions of this._byApi.values()) {
			total += subscriptions.size
		}

		return total
	}
}
