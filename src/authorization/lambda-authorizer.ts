import { randomUUID } from 'node:crypto'

import { type LambdaInvoker, parseFunctionReference } from './lambda-invoker.js'

import type { Channel } from '../channel/channel.js'
import type {
	ApiConfiguration,
	LambdaAuthorizerConfiguration,
} from '../configuration/emulator-configuration.js'
import type { Logger } from '../logging/logger.js'

export type AuthorizationOperation =
	| 'EVENT_CONNECT'
	| 'EVENT_PUBLISH'
	| 'EVENT_SUBSCRIBE'

/** What AppSync hands a Lambda authorizer. */
export type LambdaAuthorizerEvent = {
	authorizationToken: string
	requestContext: {
		apiId: string
		accountId: string
		requestId: string
		operation: AuthorizationOperation
		channelNamespaceName: string | null
		channel: string | null
	}
	requestHeaders: Record<string, string>
}

export type LambdaAuthorizerDecision = {
	authorized: boolean
	handlerContext?: Record<string, string>
	/** Why, for the log: `authorized`, `denied_by_function`, `function_error`, … */
	reason: string
	cached: boolean
}

type CacheEntry = {
	decision: LambdaAuthorizerDecision
	expiresAt: number
}

/** AppSync's ceiling on a cached answer, in seconds. */
const MAXIMUM_TTL_SECONDS = 3600

/** How many answers the cache holds before expired ones are swept. */
const CACHE_SWEEP_THRESHOLD = 10_000

/**
 * The `AWS_LAMBDA` mode: invokes the API's authorizer with AppSync's event
 * and honours its answer — `isAuthorized`, `handlerContext`, `ttlOverride`.
 * Answers are cached per API, operation, token and channel (no channel on
 * `EVENT_CONNECT`; a wildcard is part of the key as written) for
 * `ttlOverride` seconds, or the provider's `authorizerResultTtlInSeconds`
 * (default 0: no cache). A function that throws, times out or cannot be
 * reached refuses, and is not cached.
 */
export class LambdaAuthorizer {
	private readonly _cache = new Map<string, CacheEntry>()

	constructor(
		private readonly _invoker: LambdaInvoker,
		private readonly _accountId: string,
		private readonly _logger: Logger,
		private readonly _now: () => number = Date.now,
	) {}

	async authorize(input: {
		api: ApiConfiguration
		configuration: LambdaAuthorizerConfiguration
		operation: AuthorizationOperation
		token: string
		channel?: Channel
		requestHeaders: Record<string, string>
	}): Promise<LambdaAuthorizerDecision> {
		const expression = input.configuration.identityValidationExpression

		if (expression && !new RegExp(`^(?:${expression})$`).test(input.token)) {
			return {
				authorized: false,
				cached: false,
				reason: 'token_fails_identity_validation_expression',
			}
		}

		const key = [
			input.api.apiId,
			input.operation,
			input.token,
			input.operation === 'EVENT_CONNECT' ? '' : (input.channel?.path ?? ''),
		].join('\u0000')
		const now = this._now()
		const cached = this._cache.get(key)

		if (cached && cached.expiresAt > now) {
			return {
				...cached.decision,
				cached: true,
			}
		}

		if (cached) {
			this._cache.delete(key)
		}

		const event: LambdaAuthorizerEvent = {
			authorizationToken: input.token,
			requestContext: {
				accountId: this._accountId,
				apiId: input.api.apiId,
				channel:
					input.operation === 'EVENT_CONNECT'
						? null
						: (input.channel?.path ?? null),
				channelNamespaceName:
					input.operation === 'EVENT_CONNECT'
						? null
						: (input.channel?.namespace ?? null),
				operation: input.operation,
				requestId: randomUUID(),
			},
			requestHeaders: input.requestHeaders,
		}
		const reference = parseFunctionReference(input.configuration.authorizerUri)
		const startedAt = this._now()
		const result = await this._invoker.invoke(reference, event)
		const durationMilliseconds = this._now() - startedAt

		if (result.outcome === 'failed') {
			this._logger.log('authorizer_invoked', {
				apiId: input.api.apiId,
				authorized: false,
				channel: event.requestContext.channel,
				detail: result.detail,
				durationMilliseconds,
				function: reference.functionName,
				operation: input.operation,
				reason: result.reason,
				requestId: event.requestContext.requestId,
				status: result.status,
			})

			return {
				authorized: false,
				cached: false,
				reason: `authorizer_${result.reason}`,
			}
		}

		const answer = (result.payload ?? {}) as {
			handlerContext?: unknown
			isAuthorized?: unknown
			ttlOverride?: unknown
		}
		const authorized = answer.isAuthorized === true
		const handlerContext =
			answer.handlerContext && typeof answer.handlerContext === 'object'
				? (answer.handlerContext as Record<string, string>)
				: undefined
		const ttlSeconds =
			typeof answer.ttlOverride === 'number' &&
			Number.isFinite(answer.ttlOverride) &&
			answer.ttlOverride >= 0
				? Math.min(Math.floor(answer.ttlOverride), MAXIMUM_TTL_SECONDS)
				: (input.configuration.authorizerResultTtlInSeconds ?? 0)
		const decision: LambdaAuthorizerDecision = {
			authorized,
			cached: false,
			reason: authorized ? 'authorized' : 'denied_by_function',
			...(authorized &&
				handlerContext && {
					handlerContext,
				}),
		}

		this._logger.log('authorizer_invoked', {
			apiId: input.api.apiId,
			authorized,
			channel: event.requestContext.channel,
			durationMilliseconds,
			function: reference.functionName,
			handlerContext: handlerContext ?? null,
			operation: input.operation,
			requestId: event.requestContext.requestId,
			ttlSeconds,
		})

		if (ttlSeconds > 0) {
			this._sweep(now)
			this._cache.set(key, {
				decision,
				expiresAt: now + ttlSeconds * 1000,
			})
		}

		return decision
	}

	/** Drops the expired answers once the cache grows past a bound. */
	private _sweep(now: number): void {
		if (this._cache.size < CACHE_SWEEP_THRESHOLD) {
			return
		}

		for (const [key, entry] of this._cache) {
			if (entry.expiresAt <= now) {
				this._cache.delete(key)
			}
		}
	}

	/** Forgets every cached answer. */
	clear(): void {
		this._cache.clear()
	}
}
