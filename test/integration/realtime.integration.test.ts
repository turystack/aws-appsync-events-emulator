// biome-ignore-all lint/suspicious/noExplicitAny: frames and authorizer events are free-form JSON in tests
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { parseAuthorizationHeader } from '../../src/signature/signature-v4.js'
import {
	type RunningEmulator,
	signedPublish,
	startTestEmulator,
	TEST_API_KEY,
} from '../support/emulator-fixture.js'
import {
	type FakeLambda,
	type FakeLambdaAnswer,
	startFakeLambda,
} from '../support/fake-lambda.js'
import { RealtimeTestClient, sleep } from '../support/realtime-client.js'

const HTTP_HOST = 'testapi.appsync-api.us-east-1.amazonaws.com'

/**
 * The fake authorizer: a token `allow-<anything>` connects; it subscribes
 * to `/user/<anything>` and `/chat/*`; `ttl-<n>-…` answers `ttlOverride: n`;
 * anything else is refused.
 */
function authorizer(event: any): FakeLambdaAnswer {
	const token: string = event.authorizationToken ?? ''
	const ttl = /^allow-ttl-(\d+)/.exec(token)?.[1]
	const allowed = token.startsWith('allow-')

	return {
		payload: {
			isAuthorized: allowed,
			...(allowed && {
				handlerContext: {
					token,
				},
			}),
			...(ttl !== undefined && {
				ttlOverride: Number(ttl),
			}),
		},
	}
}

describe('/event/realtime', () => {
	let lambda: FakeLambda
	let running: RunningEmulator
	const clients: RealtimeTestClient[] = []

	beforeAll(async () => {
		lambda = await startFakeLambda(authorizer)
		running = await startTestEmulator({
			environment: {
				KEEP_ALIVE_INTERVAL_MILLISECONDS: '150',
			},
			lambdaEndpoint: lambda.endpoint,
		})
	})

	afterEach(() => {
		for (const client of clients.splice(0)) {
			client.close()
		}

		lambda.calls.length = 0
		lambda.setHandler(authorizer)
		running.emulator.lambdaAuthorizer.clear()
	})

	afterAll(async () => {
		await running.stop()
		await lambda.close()
	})

	async function connect(token = 'allow-connect'): Promise<RealtimeTestClient> {
		const client = await RealtimeTestClient.connect(running.realtimeUrl, {
			Authorization: token,
			host: HTTP_HOST,
		})

		clients.push(client)

		return client
	}

	const publish = (channel: string, events: unknown[]) =>
		signedPublish({
			body: JSON.stringify({
				channel,
				events: events.map((event) => JSON.stringify(event)),
			}),
			host: HTTP_HOST,
			url: `${running.httpUrl}/event`,
		})

	it('negotiates aws-appsync-event-ws, acks the init with connectionTimeoutMs, then sends ka', async () => {
		const client = await connect()

		expect(client.socket.protocol).toBe('aws-appsync-event-ws')
		expect(await client.initialize()).toEqual({
			connectionTimeoutMs: 300_000,
			type: 'connection_ack',
		})
		expect(await client.next('ka', 1_000)).toEqual({
			type: 'ka',
		})
		expect(await client.next('ka', 1_000)).toEqual({
			type: 'ka',
		})
	})

	it('invokes the authorizer through the Lambda Invoke API on connect, signed for lambda', async () => {
		await connect('allow-invoke')

		const call = lambda.calls[0]!

		expect(call.method).toBe('POST')
		expect(call.path).toBe(
			'/2015-03-31/functions/test-realtime-authorizer/invocations',
		)
		expect(call.headers['x-amz-invocation-type']).toBe('RequestResponse')
		expect(parseAuthorizationHeader(call.headers.authorization)).toMatchObject({
			accessKeyId: 'test',
			region: 'us-east-1',
			service: 'lambda',
		})
		expect(call.event).toEqual({
			authorizationToken: 'allow-invoke',
			requestContext: {
				accountId: '000000000000',
				apiId: 'testapi',
				channel: null,
				channelNamespaceName: null,
				operation: 'EVENT_CONNECT',
				requestId: expect.any(String),
			},
			requestHeaders: {
				Authorization: 'allow-invoke',
				host: HTTP_HOST,
			},
		})
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				event: 'connect',
				handlerContext: {
					token: 'allow-invoke',
				},
				mode: 'AWS_LAMBDA',
			}),
		)
	})

	it('refuses a connect the authorizer refuses: connection_error, then close', async () => {
		const client = await connect('deny-me')

		client.send({
			type: 'connection_init',
		})

		expect(await client.next('connection_error')).toEqual({
			errors: [
				{
					errorType: 'UnauthorizedException',
					message: 'You are not authorized to make this call.',
				},
			],
			type: 'connection_error',
		})
		expect(await client.closed()).toBe(1008)
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				event: 'connect_denied',
				reason: 'denied_by_function',
			}),
		)
	})

	it('refuses a handshake without the aws-appsync-event-ws subprotocol', async () => {
		await expect(
			RealtimeTestClient.connect(running.realtimeUrl, null, {
				protocols: [
					'graphql-ws',
				],
			}),
		).rejects.toMatchObject({
			statusCode: 400,
		})
	})

	it('connects with an API key where the connection modes allow it, without the Lambda', async () => {
		const client = await RealtimeTestClient.connect(running.realtimeUrl, {
			host: HTTP_HOST,
			'x-api-key': TEST_API_KEY,
		})

		clients.push(client)
		await client.initialize()
		expect(lambda.calls).toHaveLength(0)
	})

	it('subscribes when the authorizer allows, with the channel in the event; refuses when it does not', async () => {
		const client = await connect()

		await client.initialize()

		expect(
			await client.subscribe('sub-1', '/user/usr-1', {
				Authorization: 'allow-subscribe',
				host: HTTP_HOST,
			}),
		).toEqual({
			id: 'sub-1',
			type: 'subscribe_success',
		})
		expect(lambda.calls.at(-1)?.event.requestContext).toMatchObject({
			channel: '/user/usr-1',
			channelNamespaceName: 'user',
			operation: 'EVENT_SUBSCRIBE',
		})

		expect(
			await client.subscribe('sub-2', '/user/usr-2', {
				Authorization: 'nope',
				host: HTTP_HOST,
			}),
		).toEqual({
			errors: [
				{
					errorType: 'UnauthorizedException',
					message: 'You are not authorized to make this call.',
				},
			],
			id: 'sub-2',
			type: 'subscribe_error',
		})
	})

	it('refuses a subscribe whose authorizer throws (function error)', async () => {
		const client = await connect()

		lambda.setHandler(() => ({
			functionError: 'Unhandled',
			payload: {
				errorMessage: 'boom',
				errorType: 'Error',
			},
		}))

		const answer = await client.subscribe('sub-1', '/user/usr-1', {
			Authorization: 'allow-x',
		})

		expect(answer.type).toBe('subscribe_error')
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				event: 'subscribe_denied',
				reason: 'authorizer_function_error',
			}),
		)
	})

	it('refuses an invalid channel, an unknown namespace and a duplicated id', async () => {
		const client = await connect()
		const authorization = {
			Authorization: 'allow-x',
		}

		expect(
			(await client.subscribe('a', '/user/bad channel', authorization)).errors,
		).toEqual([
			{
				errorType: 'BadRequestException',
				message: 'Invalid Channel Format',
			},
		])
		expect(
			(await client.subscribe('b', '/nowhere/x', authorization)).errors[0]
				.errorType,
		).toBe('UnauthorizedException')
		expect((await client.subscribe('c', '/user/u', authorization)).type).toBe(
			'subscribe_success',
		)
		expect(
			(await client.subscribe('c', '/user/v', authorization)).errors[0].message,
		).toMatch(/duplicated/)
	})

	it('fans a publish out to every matching subscription, wildcards at any depth below', async () => {
		const first = await connect()
		const second = await connect()
		const authorization = {
			Authorization: 'allow-x',
		}

		await first.subscribe('room', '/chat/room-1', authorization)
		await first.subscribe('all-chat', '/chat/*', authorization)
		await second.subscribe('room-deep', '/chat/room-1/*', authorization)
		await second.subscribe('user', '/user/usr-1', authorization)

		expect(
			(
				await publish('/chat/room-1', [
					{
						type: 'one',
					},
				])
			).status,
		).toBe(200)
		expect(await first.next((frame) => frame.id === 'room')).toEqual({
			event: '{"type":"one"}',
			id: 'room',
			type: 'data',
		})
		expect((await first.next((frame) => frame.id === 'all-chat')).event).toBe(
			'{"type":"one"}',
		)

		await publish('/chat/room-1/thread-9', [
			{
				type: 'deep',
			},
		])
		expect((await second.next((frame) => frame.id === 'room-deep')).event).toBe(
			'{"type":"deep"}',
		)
		expect((await first.next((frame) => frame.id === 'all-chat')).event).toBe(
			'{"type":"deep"}',
		)

		await sleep(100)
		expect(first.unread('data')).toEqual([])
		expect(second.unread('data')).toEqual([])
	})

	it('delivers each event of a batch as its own data frame, in order', async () => {
		const client = await connect()

		await client.subscribe('s', '/user/usr-1', {
			Authorization: 'allow-x',
		})
		await publish(
			'/user/usr-1',
			[
				1,
				2,
				3,
			],
		)

		const frames = [
			await client.next('data'),
			await client.next('data'),
			await client.next('data'),
		]

		expect(frames.map((frame) => frame.event)).toEqual([
			'1',
			'2',
			'3',
		])
	})

	it('refuses a publish from a client to an IAM-only namespace', async () => {
		const client = await connect()

		client.send({
			authorization: {
				Authorization: 'allow-x',
			},
			channel: '/user/usr-1',
			events: [
				'{"type":"forged"}',
			],
			id: 'pub-1',
			type: 'publish',
		})

		expect(await client.next('publish_error')).toEqual({
			errors: [
				{
					errorType: 'UnauthorizedException',
					message: 'You are not authorized to make this call.',
				},
			],
			id: 'pub-1',
			type: 'publish_error',
		})
		expect(
			lambda.calls.map((call) => call.event.requestContext.operation),
		).toEqual([
			'EVENT_CONNECT',
		])
	})

	it('publishes over the socket where the namespace allows the API key', async () => {
		const client = await connect()

		client.send({
			authorization: {
				'x-api-key': TEST_API_KEY,
			},
			channel: '/open/news',
			id: 'sub-open',
			type: 'subscribe',
		})
		await client.next('subscribe_success')
		client.send({
			authorization: {
				'x-api-key': TEST_API_KEY,
			},
			channel: '/open/news',
			events: [
				'"hello"',
			],
			id: 'pub-open',
			type: 'publish',
		})

		expect(await client.next('publish_success')).toEqual({
			failed: [],
			id: 'pub-open',
			successful: [
				{
					identifier: expect.any(String),
					index: 0,
				},
			],
			type: 'publish_success',
		})
		expect((await client.next('data')).event).toBe('"hello"')
	})

	it('unsubscribes: success, no more data; an unknown id is an unsubscribe_error', async () => {
		const client = await connect()

		await client.subscribe('s', '/user/usr-1', {
			Authorization: 'allow-x',
		})
		client.send({
			id: 's',
			type: 'unsubscribe',
		})
		expect(await client.next('unsubscribe_success')).toEqual({
			id: 's',
			type: 'unsubscribe_success',
		})

		await publish(
			'/user/usr-1',
			[
				1,
			],
		)
		await sleep(100)
		expect(client.unread('data')).toEqual([])

		client.send({
			id: 's',
			type: 'unsubscribe',
		})
		expect(await client.next('unsubscribe_error')).toEqual({
			errors: [
				{
					errorType: 'UnknownOperationError',
					message: 'Unknown operation id s',
				},
			],
			id: 's',
			type: 'unsubscribe_error',
		})
	})

	it('caches an answer for its ttlOverride, per channel; ttl 0 calls every time', async () => {
		const client = await connect('allow-ttl-60')
		const cachedAuthorization = {
			Authorization: 'allow-ttl-60',
		}

		await client.subscribe('a', '/user/usr-1', cachedAuthorization)
		await client.subscribe('b', '/user/usr-1', cachedAuthorization)
		await client.subscribe('c', '/user/usr-2', cachedAuthorization)

		const subscribes = () =>
			lambda.calls.filter(
				(call) => call.event.requestContext.operation === 'EVENT_SUBSCRIBE',
			).length

		expect(subscribes()).toBe(2)

		const uncached = {
			Authorization: 'allow-ttl-0',
		}

		await client.subscribe('d', '/user/usr-3', uncached)
		await client.subscribe('e', '/user/usr-3', uncached)
		expect(subscribes()).toBe(4)
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				cached: true,
				event: 'subscribe',
				subscriptionId: 'b',
			}),
		)
	})

	it('drops a connection’s subscriptions when it closes', async () => {
		const client = await connect()

		await client.subscribe('s', '/user/usr-1', {
			Authorization: 'allow-x',
		})
		expect(running.emulator.registry.count('testapi')).toBe(1)
		client.close()
		await client.closed()
		await sleep(50)
		expect(running.emulator.registry.count('testapi')).toBe(0)
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				event: 'disconnect',
				subscriptions: 1,
			}),
		)
	})

	it('answers an unknown message type with an error frame', async () => {
		const client = await connect()

		client.send({
			type: 'start',
		})
		expect((await client.next('error')).errors[0].errorType).toBe(
			'UnsupportedOperation',
		)
	})
})

describe('/event/realtime with CONNECTION_DENIAL=http and DATA_EVENT_FORMAT=array', () => {
	let lambda: FakeLambda
	let running: RunningEmulator

	beforeAll(async () => {
		lambda = await startFakeLambda(authorizer)
		running = await startTestEmulator({
			environment: {
				CONNECTION_DENIAL: 'http',
				DATA_EVENT_FORMAT: 'array',
			},
			lambdaEndpoint: lambda.endpoint,
		})
	})

	afterAll(async () => {
		await running.stop()
		await lambda.close()
	})

	it('answers a refused connect 401 at the handshake', async () => {
		await expect(
			RealtimeTestClient.connect(running.realtimeUrl, {
				Authorization: 'deny',
			}),
		).rejects.toMatchObject({
			statusCode: 401,
		})
	})

	it('wraps the event in a one-element array, as the guide’s example', async () => {
		const client = await RealtimeTestClient.connect(running.realtimeUrl, {
			Authorization: 'allow-x',
		})

		await client.subscribe('s', '/user/usr-1', {
			Authorization: 'allow-x',
		})
		await signedPublish({
			body: JSON.stringify({
				channel: '/user/usr-1',
				events: [
					'"my event content"',
				],
			}),
			url: `${running.httpUrl}/event`,
		})
		expect(await client.next('data')).toEqual({
			event: [
				'"my event content"',
			],
			id: 's',
			type: 'data',
		})
		client.close()
	})
})
