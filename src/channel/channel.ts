/** AppSync Events' ceiling on a channel's segments, the namespace included. */
export const MAXIMUM_CHANNEL_SEGMENTS = 5

/**
 * One segment, as the WebSocket protocol page writes the channel's pattern:
 * 1 to 50 letters, digits and dashes, starting and ending with a letter or
 * a digit.
 */
const SEGMENT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/

/** The wildcard segment of a subscription (`/namespace/*`). */
export const WILDCARD_SEGMENT = '*'

/** A channel read into its segments. */
export type Channel = {
	/** The segments without the wildcard: the first is the namespace. */
	segments: string[]
	namespace: string
	/** Whether it ends in `*` (subscriptions only). */
	wildcard: boolean
	/** Leading slash, no trailing one: `/chat/conversation/42`, `/chat/*`. */
	path: string
}

/**
 * A channel as AppSync takes it: an optional leading and trailing slash, 1 to
 * 5 segments. With `allowWildcard`, the last segment may be `*` (a
 * subscription to every channel under the segments before it); a lone `/*`
 * names no namespace and is refused. `null` for anything else.
 */
export function parseChannel(
	value: unknown,
	options: {
		allowWildcard: boolean
	},
): Channel | null {
	if (typeof value !== 'string' || value.length === 0) {
		return null
	}

	let text = value

	if (text.startsWith('/')) {
		text = text.slice(1)
	}

	if (text.endsWith('/')) {
		text = text.slice(0, -1)
	}

	const parts = text.split('/')

	if (parts.length === 0 || parts.length > MAXIMUM_CHANNEL_SEGMENTS) {
		return null
	}

	const wildcard =
		options.allowWildcard && parts[parts.length - 1] === WILDCARD_SEGMENT
	const segments = wildcard ? parts.slice(0, -1) : parts

	if (segments.length === 0) {
		return null
	}

	if (!segments.every((segment) => SEGMENT_PATTERN.test(segment))) {
		return null
	}

	const namespace = segments[0] as string

	return {
		namespace,
		path: `/${parts.join('/')}`,
		segments,
		wildcard,
	}
}

/**
 * Whether a published channel reaches a subscription: the same segments, or,
 * for a wildcard, the subscription's segments followed by at least one more
 * (`/chat/*` hears `/chat/a` and `/chat/a/b`, not `/chat`). Case-sensitive.
 */
export function channelMatches(
	subscription: Channel,
	published: Channel,
): boolean {
	if (subscription.wildcard) {
		return (
			published.segments.length > subscription.segments.length &&
			subscription.segments.every(
				(segment, index) => published.segments[index] === segment,
			)
		)
	}

	return (
		published.segments.length === subscription.segments.length &&
		subscription.segments.every(
			(segment, index) => published.segments[index] === segment,
		)
	)
}
