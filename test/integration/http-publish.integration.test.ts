// biome-ignore-all lint/suspicious/noExplicitAny: frames and authorizer events are free-form JSON in tests
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
	type RunningEmulator,
	sendRaw,
	signedPublish,
	startTestEmulator,
	TEST_API_KEY,
} from '../support/emulator-fixture.js'
import { type FakeLambda, startFakeLambda } from '../support/fake-lambda.js'

const body = (channel: unknown, events: unknown) =>
	JSON.stringify({
		channel,
		events,
	})
const event = (value: unknown) => JSON.stringify(value)

describe('POST /event', () => {
	let lambda: FakeLambda
	let running: RunningEmulator

	beforeAll(async () => {
		lambda = await startFakeLambda(() => ({
			payload: {
				isAuthorized: true,
			},
		}))
		running = await startTestEmulator({
			lambdaEndpoint: lambda.endpoint,
		})
	})

	afterAll(async () => {
		await running.stop()
		await lambda.close()
	})

	const publish = (payload: string) =>
		signedPublish({
			body: payload,
			url: `${running.httpUrl}/event`,
		})

	it('answers { failed, successful } with an identifier and index per event', async () => {
		const response = await publish(
			body('/user/usr-1', [
				event({
					type: 'a',
				}),
				event({
					type: 'b',
				}),
			]),
		)

		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toBe(
			'application/json; charset=UTF-8',
		)

		const answer = (await response.json()) as any

		expect(Object.keys(answer)).toEqual([
			'failed',
			'successful',
		])
		expect(answer).toEqual({
			failed: [],
			successful: [
				{
					identifier: expect.stringMatching(/^[0-9a-f-]{36}$/),
					index: 0,
				},
				{
					identifier: expect.stringMatching(/^[0-9a-f-]{36}$/),
					index: 1,
				},
			],
		})
		expect(running.logs.at(-1)).toMatchObject({
			channel: '/user/usr-1',
			event: 'publish',
			events: 2,
			mode: 'AWS_IAM',
			transport: 'http',
		})
	})

	it('accepts a channel without its leading slash, as the guide writes it', async () => {
		expect(
			(
				await publish(
					body('user/usr-1', [
						event(1),
					]),
				)
			).status,
		).toBe(200)
	})

	it('refuses an unsigned publish to an IAM namespace with the bare 401', async () => {
		const response = await sendRaw(
			`${running.httpUrl}/event`,
			body('/user/usr-1', [
				event(1),
			]),
			{
				'content-type': 'application/json',
			},
		)

		expect(response.status).toBe(401)
		expect(response.headers.get('x-amzn-errortype')).toBe(
			'UnauthorizedException',
		)
		expect(await response.json()).toEqual({
			errors: [
				{
					errorType: 'UnauthorizedException',
				},
			],
		})
	})

	it('refuses a Lambda token or an API key on an IAM-only namespace', async () => {
		const attempts: Record<string, string>[] = [
			{
				authorization: 'token-1',
			},
			{
				'x-api-key': TEST_API_KEY,
			},
		]

		for (const headers of attempts) {
			const response = await sendRaw(
				`${running.httpUrl}/event`,
				body('/user/usr-1', [
					event(1),
				]),
				headers,
			)

			expect(response.status).toBe(401)
		}

		expect(lambda.calls).toHaveLength(0)
	})

	it('refuses a malformed SigV4 header', async () => {
		const response = await sendRaw(
			`${running.httpUrl}/event`,
			body('/user/usr-1', [
				event(1),
			]),
			{
				authorization: 'AWS4-HMAC-SHA256 Credential=test/x, Signature=zz',
			},
		)

		expect(response.status).toBe(403)
		expect(((await response.json()) as any).errors[0].errorType).toBe(
			'IncompleteSignatureException',
		)
	})

	it.each([
		'/user/a b',
		'/user/*',
		'/a/b/c/d/e/f',
		`/user/${'x'.repeat(51)}`,
		'/user/-x',
		'/user/usr_1',
	])(
		'refuses the channel %j as AppSync does (400 Invalid Channel Format)',
		async (channel) => {
			const response = await publish(
				body(channel, [
					event(1),
				]),
			)

			expect(response.status).toBe(400)
			expect(await response.json()).toEqual({
				errors: [
					{
						errorType: 'BadRequestException',
						message: 'Invalid Channel Format',
					},
				],
			})
		},
	)

	it('takes five events, refuses six', async () => {
		const five = Array.from(
			{
				length: 5,
			},
			(_, index) => event(index),
		)

		expect((await publish(body('/user/usr-1', five))).status).toBe(200)

		const response = await publish(
			body('/user/usr-1', [
				...five,
				event(5),
			]),
		)

		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({
			errors: [
				{
					errorType: 'BadRequestException',
					message: 'Input exceeded 5 event limit',
				},
			],
		})
	})

	it('refuses an unknown namespace with the bare 401', async () => {
		const response = await publish(
			body('/nope/a', [
				event(1),
			]),
		)

		expect(response.status).toBe(401)
		expect(await response.json()).toEqual({
			errors: [
				{
					errorType: 'UnauthorizedException',
				},
			],
		})
	})

	it('answers the body errors AppSync answers', async () => {
		const cases: Array<
			[
				string,
				unknown,
			]
		> = [
			[
				'not json',
				{
					errors: [
						{
							errorType: 'SerializationException',
							message: 'Unable to parse request body',
						},
					],
				},
			],
			[
				JSON.stringify({
					events: [
						event(1),
					],
				}),
				{
					errors: [
						{
							errorType: 'BadRequestException',
							message: 'Missing channel',
						},
					],
				},
			],
			[
				JSON.stringify({
					channel: '/user/a',
				}),
				{
					errors: [
						{
							errorType: 'BadRequestException',
							message: 'Missing events',
						},
					],
				},
			],
			[
				body('/user/a', 'x'),
				{
					errors: [
						{
							errorType: 'SerializationException',
							message: 'Expected list or null',
						},
					],
				},
			],
			[
				body('/user/a', [
					{
						a: 1,
					},
				]),
				{
					errors: [
						{
							errorType: 'SerializationException',
							message: 'Start of structure or map found where not expected.',
						},
					],
				},
			],
		]

		for (const [payload, expected] of cases) {
			const response = await publish(payload)

			expect(response.status).toBe(400)
			expect(await response.json()).toEqual(expected)
		}

		// AWS writes `message` before `errorType` for SerializationException.
		const text = await (await publish('not json')).text()

		expect(text).toBe(
			'{"errors":[{"message":"Unable to parse request body","errorType":"SerializationException"}]}',
		)
	})

	it.each([
		[
			'an array',
			'[]',
			'Unable to parse request body',
		],
		[
			'null',
			'null',
			'Unable to parse request body',
		],
		[
			'an empty batch',
			body('/user/a', []),
			'Missing events',
		],
		[
			'more than two full batches of bytes',
			body('/user/a', [
				'x'.repeat(3 * 1024 * 1024),
			]),
			'Request body too large',
		],
	])('refuses %s with 400', async (_name, payload, message) => {
		const response = await publish(payload)

		expect(response.status).toBe(400)
		expect(((await response.json()) as any).errors[0].message).toBe(message)
	})

	it('lists an event over 240 KB under failed and reaches nobody when none is left', async () => {
		running.logs.length = 0

		const response = await publish(
			body('/user/usr-1', [
				event('x'.repeat(240 * 1024)),
			]),
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			failed: [
				{
					code: 400,
					errorMessage: 'Event exceeds the 240 KB limit',
					identifier: expect.any(String),
					index: 0,
				},
			],
			successful: [],
		})
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				event: 'publish',
				failed: 1,
				reached: 0,
			}),
		)
	})

	it('lists an event that is no JSON under failed and broadcasts the rest', async () => {
		const response = await publish(
			body('/user/usr-1', [
				event({
					ok: true,
				}),
				'{not json',
			]),
		)
		const answer = (await response.json()) as any

		expect(response.status).toBe(200)
		expect(answer.successful).toEqual([
			{
				identifier: expect.any(String),
				index: 0,
			},
		])
		expect(answer.failed).toEqual([
			{
				code: 400,
				errorMessage: 'Event is not a valid JSON value',
				identifier: expect.any(String),
				index: 1,
			},
		])
	})

	it('publishes with an API key where the namespace allows it, refuses a wrong key with the message', async () => {
		const good = await sendRaw(
			`${running.httpUrl}/event`,
			body('/open/news', [
				event('hi'),
			]),
			{
				'x-api-key': TEST_API_KEY,
			},
		)

		expect(good.status).toBe(200)

		const bad = await sendRaw(
			`${running.httpUrl}/event`,
			body('/open/news', [
				event('hi'),
			]),
			{
				'x-api-key': 'da2-wrong',
			},
		)

		expect(bad.status).toBe(401)
		expect(await bad.json()).toEqual({
			errors: [
				{
					errorType: 'UnauthorizedException',
					message: 'You are not authorized to make this call.',
				},
			],
		})
	})

	it('answers 404 for other paths and methods, and serves /health', async () => {
		const other = await fetch(`${running.httpUrl}/event`)

		expect(other.status).toBe(404)
		expect(await other.json()).toEqual({
			errors: [
				{
					errorType: 'UnknownOperationException',
					message: 'Unknown Operation Request.',
				},
			],
		})

		const health = await fetch(`${running.httpUrl}/health`)

		expect(health.status).toBe(200)
		expect(await health.json()).toMatchObject({
			apis: [
				'testapi',
			],
			status: 'ok',
		})
	})
})

describe('POST /event with SIGV4_VERIFY=strict', () => {
	let lambda: FakeLambda
	let running: RunningEmulator

	beforeAll(async () => {
		lambda = await startFakeLambda(() => ({
			payload: {
				isAuthorized: true,
			},
		}))
		running = await startTestEmulator({
			environment: {
				SIGV4_CREDENTIALS: 'test:test',
				SIGV4_VERIFY: 'strict',
			},
			lambdaEndpoint: lambda.endpoint,
		})
	})

	afterAll(async () => {
		await running.stop()
		await lambda.close()
	})

	const payload = body('/user/usr-1', [
		event(1),
	])

	it('accepts the configured key, signed for the host the request names', async () => {
		const response = await signedPublish({
			body: payload,
			host: 'testapi.appsync-api.us-east-1.amazonaws.com',
			url: `${running.httpUrl}/event`,
		})

		expect(response.status).toBe(200)
	})

	it('refuses another secret with AWS signature mismatch (400)', async () => {
		const response = await signedPublish({
			body: payload,
			credentials: {
				accessKeyId: 'test',
				secretAccessKey: 'nope',
			},
			url: `${running.httpUrl}/event`,
		})

		expect(response.status).toBe(400)

		const answer = (await response.json()) as any

		expect(answer.errors[0].errorType).toBe('BadRequestException')
		expect(answer.errors[0].message).toMatch(
			/^The request signature we calculated does not match the signature you provided\./,
		)
	})

	it('refuses an unknown access key (403)', async () => {
		const response = await signedPublish({
			body: payload,
			credentials: {
				accessKeyId: 'AKIAOTHER',
				secretAccessKey: 'test',
			},
			url: `${running.httpUrl}/event`,
		})

		expect(response.status).toBe(403)
	})
})

describe('POST /event with API_ROUTING=host', () => {
	let lambda: FakeLambda
	let running: RunningEmulator

	beforeAll(async () => {
		lambda = await startFakeLambda(() => ({
			payload: {
				isAuthorized: true,
			},
		}))
		running = await startTestEmulator({
			environment: {
				API_ROUTING: 'host',
			},
			lambdaEndpoint: lambda.endpoint,
		})
	})

	afterAll(async () => {
		await running.stop()
		await lambda.close()
	})

	it('serves the API its host names, and 404 Unable to find the Api for another', async () => {
		const payload = body('/user/usr-1', [
			event(1),
		])
		const known = await signedPublish({
			body: payload,
			host: 'testapi.appsync-api.localhost',
			url: `${running.httpUrl}/event`,
		})

		expect(known.status).toBe(200)

		const unknown = await signedPublish({
			body: payload,
			host: 'other.appsync-api.localhost',
			url: `${running.httpUrl}/event`,
		})

		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({
			errors: [
				{
					errorType: 'ResourceNotFoundException',
					message: 'Unable to find the Api.',
				},
			],
		})
	})
})
