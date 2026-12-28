// biome-ignore-all lint/suspicious/noExplicitAny: frames are free-form JSON in tests
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
	type RunningEmulator,
	startTestEmulator,
	TEST_API_KEY,
} from '../support/emulator-fixture.js'
import {
	type FakeLambda,
	type FakeLambdaAnswer,
	startFakeLambda,
} from '../support/fake-lambda.js'
import {
	type Frame,
	RealtimeTestClient,
	sleep,
} from '../support/realtime-client.js'

const API_KEY = {
	'x-api-key': TEST_API_KEY,
}

function authorizer(event: any): FakeLambdaAnswer {
	const token: string = event.authorizationToken ?? ''

	return {
		delayMilliseconds: token === 'allow-slow' ? 200 : 0,
		payload: {
			isAuthorized: token.startsWith('allow'),
		},
	}
}

describe('/event/realtime refusals', () => {
	let lambda: FakeLambda
	let running: RunningEmulator
	const clients: RealtimeTestClient[] = []

	beforeAll(async () => {
		lambda = await startFakeLambda(authorizer)
		running = await startTestEmulator({
			lambdaEndpoint: lambda.endpoint,
		})
	})

	afterEach(() => {
		for (const client of clients.splice(0)) {
			client.close()
		}

		running.logs.length = 0
	})

	afterAll(async () => {
		await running.stop()
		await lambda.close()
	})

	async function connect(
		headers: Record<string, string> | null = API_KEY,
	): Promise<RealtimeTestClient> {
		const client = await RealtimeTestClient.connect(
			running.realtimeUrl,
			headers,
		)

		clients.push(client)

		return client
	}

	async function answerTo(frame: Frame): Promise<Frame> {
		const client = await connect()

		client.send(frame)

		return client.next()
	}

	it.each([
		[
			'text that is no JSON',
			'{nope',
			'Message is not valid JSON',
		],
		[
			'JSON that is no object',
			'"subscribe"',
			'Message is not a JSON object',
		],
	])(
		'answers %s with an error frame and keeps the socket',
		async (_name, text, message) => {
			const client = await connect()

			client.socket.send(text)

			expect(await client.next('error')).toEqual({
				errors: [
					{
						errorType: 'BadRequestException',
						message,
					},
				],
				type: 'error',
			})
			expect((await client.initialize()).type).toBe('connection_ack')
		},
	)

	it('ignores a client’s own ka', async () => {
		const client = await connect()

		client.send({
			type: 'ka',
		})
		await client.initialize()

		expect(client.unread()).toEqual([])
	})

	it.each([
		[
			'an id with characters outside the pattern',
			{
				channel: '/open/a',
				id: 'a b',
			},
			'a b',
			'Invalid subscription id',
		],
		[
			'no id',
			{
				channel: '/open/a',
			},
			null,
			'Invalid subscription id',
		],
		[
			'no credentials',
			{
				authorization: [
					'x-api-key',
				],
				channel: '/open/a',
				id: 'sub',
			},
			'sub',
			'You are not authorized to make this call.',
		],
	])('refuses a subscribe with %s', async (_name, frame, id, message) => {
		expect(
			await answerTo({
				...frame,
				type: 'subscribe',
			}),
		).toEqual({
			errors: [
				{
					errorType: expect.any(String),
					message,
				},
			],
			id,
			type: 'subscribe_error',
		})
		expect(running.emulator.registry.count()).toBe(0)
	})

	it.each([
		[
			'no id',
			{
				id: 1,
			},
			'Invalid publish id',
		],
		[
			'a wildcard channel',
			{
				channel: '/open/*',
			},
			'Invalid Channel Format',
		],
		[
			'events that are no list',
			{
				events: '"a"',
			},
			'Missing events',
		],
		[
			'an empty batch',
			{
				events: [],
			},
			'Missing events',
		],
		[
			'an event that is no string',
			{
				events: [
					1,
				],
			},
			'Missing events',
		],
		[
			'six events',
			{
				events: Array.from(
					{
						length: 6,
					},
					() => '"a"',
				),
			},
			'Input exceeded 5 event limit',
		],
		[
			'an unknown namespace',
			{
				channel: '/nowhere/a',
			},
			'You are not authorized to make this call.',
		],
		[
			'no credentials',
			{
				authorization: undefined,
			},
			'You are not authorized to make this call.',
		],
	])('refuses a publish with %s', async (_name, overrides, message) => {
		const answer = await answerTo({
			authorization: API_KEY,
			channel: '/open/a',
			events: [
				'"a"',
			],
			id: 'pub',
			type: 'publish',
			...overrides,
		})

		expect(answer.type).toBe('publish_error')
		expect(answer.errors[0].message).toBe(message)
		expect(running.logs.map((line) => line.event)).toContain('publish_denied')
		expect(running.logs.map((line) => line.event)).not.toContain('publish')
	})

	it('registers no subscription when the socket closes while the authorizer decides', async () => {
		const client = await connect()

		lambda.calls.length = 0
		client.send({
			authorization: {
				Authorization: 'allow-slow',
			},
			channel: '/user/a',
			id: 'late',
			type: 'subscribe',
		})
		await expect.poll(() => lambda.calls.length).toBe(1)
		client.close()
		await client.closed()
		await sleep(300)

		expect(running.emulator.registry.count()).toBe(0)
		expect(running.logs.map((line) => line.event)).toContain('disconnect')
		expect(running.logs.map((line) => line.event)).not.toContain('subscribe')
	})

	it('refuses a connect without credentials: connection_error with the message, then close 1008', async () => {
		const client = await connect(null)

		client.send({
			type: 'connection_init',
		})

		expect(await client.next()).toEqual({
			errors: [
				{
					errorType: 'UnauthorizedException',
					message: 'You are not authorized to make this call.',
				},
			],
			type: 'connection_error',
		})
		expect(await client.closed()).toBe(1008)
	})

	it('closes a refused connect that never speaks', async () => {
		const client = await connect(null)

		expect((await client.next('connection_error', 8_000)).type).toBe(
			'connection_error',
		)
		expect(await client.closed()).toBe(1008)
	})

	it('answers 404 at the handshake for a path other than /event/realtime', async () => {
		await expect(
			RealtimeTestClient.connect(
				running.realtimeUrl.replace('/event/realtime', '/graphql'),
				API_KEY,
			),
		).rejects.toMatchObject({
			statusCode: 404,
		})
	})

	it('answers 400 at the handshake for a header- subprotocol that is no JSON', async () => {
		await expect(
			RealtimeTestClient.connect(running.realtimeUrl, null, {
				protocols: [
					'aws-appsync-event-ws',
					'header-bm9wZQ',
				],
			}),
		).rejects.toMatchObject({
			statusCode: 400,
		})
	})

	it('closes a connection at its maximum duration', async () => {
		const shortLived = await startTestEmulator({
			environment: {
				MAXIMUM_CONNECTION_DURATION_MILLISECONDS: '100',
			},
			lambdaEndpoint: lambda.endpoint,
		})

		try {
			const client = await RealtimeTestClient.connect(
				shortLived.realtimeUrl,
				API_KEY,
			)

			expect(await client.closed()).toBe(1000)
			await expect
				.poll(() => shortLived.logs)
				.toContainEqual(
					expect.objectContaining({
						event: 'disconnect',
						reason: 'Maximum connection duration reached',
					}),
				)
		} finally {
			await shortLived.stop()
		}
	})

	it('host routing: answers 404 at the handshake when no host names an API', async () => {
		const byHost = await startTestEmulator({
			environment: {
				API_ROUTING: 'host',
			},
			lambdaEndpoint: lambda.endpoint,
		})

		try {
			await expect(
				RealtimeTestClient.connect(byHost.realtimeUrl, API_KEY),
			).rejects.toMatchObject({
				statusCode: 404,
			})

			const client = await RealtimeTestClient.connect(byHost.realtimeUrl, {
				...API_KEY,
				Host: 'testapi.appsync-api.us-east-1.amazonaws.com',
			})

			expect((await client.initialize()).type).toBe('connection_ack')
			client.close()
		} finally {
			await byHost.stop()
		}
	})
})
