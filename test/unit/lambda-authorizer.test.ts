// biome-ignore-all lint/suspicious/noExplicitAny: frames and authorizer events are free-form JSON in tests
import { describe, expect, it } from 'vitest'

import { LambdaAuthorizer } from '../../src/authorization/lambda-authorizer.js'
import {
	type InvocationResult,
	type LambdaInvoker,
	parseFunctionReference,
} from '../../src/authorization/lambda-invoker.js'
import { parseChannel } from '../../src/channel/channel.js'
import { silentLogger } from '../../src/logging/logger.js'
import { testConfigurationFile } from '../support/emulator-fixture.js'

const api = testConfigurationFile().apis![0]!
const channel = parseChannel('/chat/room-1', {
	allowWildcard: true,
})!

function harness(answer: (event: any) => InvocationResult) {
	let now = 1_000_000
	const events: any[] = []
	const invoker = {
		async invoke(_reference: unknown, event: unknown) {
			events.push(event)

			return answer(event)
		},
	} as unknown as LambdaInvoker
	const authorizer = new LambdaAuthorizer(
		invoker,
		'000000000000',
		silentLogger,
		() => now,
	)

	return {
		advance(milliseconds: number) {
			now += milliseconds
		},
		authorize: (
			overrides: Partial<Parameters<LambdaAuthorizer['authorize']>[0]> = {},
		) =>
			authorizer.authorize({
				api,
				channel,
				configuration: {
					authorizerUri: 'fn',
				},
				operation: 'EVENT_SUBSCRIBE',
				requestHeaders: {
					Authorization: 'token-1',
				},
				token: 'token-1',
				...overrides,
			}),
		events,
	}
}

const returned = (payload: unknown): InvocationResult => ({
	outcome: 'returned',
	payload,
	status: 200,
})

describe('LambdaAuthorizer', () => {
	it('sends AppSync event shape, and null channel fields on connect', async () => {
		const test = harness(() =>
			returned({
				isAuthorized: true,
			}),
		)

		await test.authorize()
		await test.authorize({
			operation: 'EVENT_CONNECT',
		})

		expect(test.events[0]).toEqual({
			authorizationToken: 'token-1',
			requestContext: {
				accountId: '000000000000',
				apiId: 'testapi',
				channel: '/chat/room-1',
				channelNamespaceName: 'chat',
				operation: 'EVENT_SUBSCRIBE',
				requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
			},
			requestHeaders: {
				Authorization: 'token-1',
			},
		})
		expect(test.events[1].requestContext).toMatchObject({
			channel: null,
			channelNamespaceName: null,
			operation: 'EVENT_CONNECT',
		})
	})

	it('honours isAuthorized strictly and passes handlerContext', async () => {
		const answers = [
			{
				handlerContext: {
					user_id: 'usr_1',
				},
				isAuthorized: true,
			},
			{
				isAuthorized: 'yes',
			},
			{},
			null,
		]
		const test = harness(() => returned(answers.shift()))

		expect(await test.authorize()).toEqual({
			authorized: true,
			cached: false,
			handlerContext: {
				user_id: 'usr_1',
			},
			reason: 'authorized',
		})

		for (let index = 0; index < 3; index += 1) {
			expect((await test.authorize()).authorized).toBe(false)
		}
	})

	it('caches for ttlOverride seconds per token, operation and channel', async () => {
		const test = harness(() =>
			returned({
				isAuthorized: true,
				ttlOverride: 10,
			}),
		)

		await test.authorize()
		expect((await test.authorize()).cached).toBe(true)
		expect(test.events).toHaveLength(1)

		await test.authorize({
			token: 'token-2',
		})
		await test.authorize({
			channel: parseChannel('/chat/room-2', {
				allowWildcard: false,
			})!,
		})
		await test.authorize({
			operation: 'EVENT_PUBLISH',
		})
		expect(test.events).toHaveLength(4)

		test.advance(10_001)
		expect((await test.authorize()).cached).toBe(false)
		expect(test.events).toHaveLength(5)
	})

	it('caches a refusal too', async () => {
		const test = harness(() =>
			returned({
				isAuthorized: false,
				ttlOverride: 5,
			}),
		)

		await test.authorize()
		expect(await test.authorize()).toMatchObject({
			authorized: false,
			cached: true,
		})
		expect(test.events).toHaveLength(1)
	})

	it('caches a connect regardless of channel', async () => {
		const test = harness(() =>
			returned({
				isAuthorized: true,
				ttlOverride: 60,
			}),
		)

		await test.authorize({
			operation: 'EVENT_CONNECT',
		})
		await test.authorize({
			channel: undefined,
			operation: 'EVENT_CONNECT',
		})
		expect(test.events).toHaveLength(1)
	})

	it('uses the provider TTL without ttlOverride, and never caches at 0', async () => {
		const test = harness(() =>
			returned({
				isAuthorized: true,
			}),
		)
		const withTtl = {
			configuration: {
				authorizerResultTtlInSeconds: 30,
				authorizerUri: 'fn',
			},
		}

		await test.authorize(withTtl)
		await test.authorize(withTtl)
		expect(test.events).toHaveLength(1)

		await test.authorize({
			token: 'no-ttl',
		})
		await test.authorize({
			token: 'no-ttl',
		})
		expect(test.events).toHaveLength(3)

		const zero = harness(() =>
			returned({
				isAuthorized: true,
				ttlOverride: 0,
			}),
		)

		await zero.authorize(withTtl)
		await zero.authorize(withTtl)
		expect(zero.events).toHaveLength(2)
	})

	it('refuses, uncached, when the function fails', async () => {
		const test = harness(() => ({
			outcome: 'failed',
			reason: 'function_error',
			status: 200,
		}))

		expect(await test.authorize()).toEqual({
			authorized: false,
			cached: false,
			reason: 'authorizer_function_error',
		})
		await test.authorize()
		expect(test.events).toHaveLength(2)
	})

	it('refuses a token the identity validation expression does not match, without calling', async () => {
		const test = harness(() =>
			returned({
				isAuthorized: true,
			}),
		)

		expect(
			await test.authorize({
				configuration: {
					authorizerUri: 'fn',
					identityValidationExpression: 'token-[0-9]+',
				},
				token: 'other',
			}),
		).toMatchObject({
			authorized: false,
			reason: 'token_fails_identity_validation_expression',
		})
		expect(test.events).toHaveLength(0)
	})
})

describe('parseFunctionReference', () => {
	it('reads an ARN, a qualified ARN and a name', () => {
		expect(
			parseFunctionReference(
				'arn:aws:lambda:us-east-1:000000000000:function:authorizer',
			),
		).toEqual({
			functionName: 'authorizer',
			region: 'us-east-1',
		})
		expect(
			parseFunctionReference(
				'arn:aws:lambda:eu-west-1:111122223333:function:authorizer:live',
			),
		).toEqual({
			functionName: 'authorizer',
			qualifier: 'live',
			region: 'eu-west-1',
		})
		expect(parseFunctionReference(' authorizer ')).toEqual({
			functionName: 'authorizer',
		})
	})
})
