// biome-ignore-all lint/suspicious/noExplicitAny: frames and authorizer events are free-form JSON in tests
import { readFileSync } from 'node:fs'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { decodeHeaderProtocol } from '../../src/realtime/realtime-gateway.js'
import {
	type RunningEmulator,
	sendRaw,
	signedPublish,
	startTestEmulator,
	TEST_API_KEY,
	testConfigurationFile,
} from '../support/emulator-fixture.js'
import { type FakeLambda, startFakeLambda } from '../support/fake-lambda.js'
import { RealtimeTestClient } from '../support/realtime-client.js'

/**
 * The protocol as `MoldaRealtime` (Swift) and `molda-realtime` (Kotlin)
 * speak it: `native-molda/conformance/realtime.json`, read by both
 * runtimes' tests. Here the emulator plays the server those clients meet.
 */
const conformance = JSON.parse(
	readFileSync(
		new URL('../../../native-molda/conformance/realtime.json', import.meta.url),
		'utf8',
	),
) as {
	subprotocols: Array<{
		name: string
		headers: Record<string, string>
		protocols: string[]
	}>
	frames: Array<{
		name: string
		kind: string
		frame: Record<string, any>
	}>
	events: Array<{
		name: string
		message: string
		events: Array<{
			type: string | null
			payload: unknown
		}>
	}>
}

/** How both runtimes read a `data` message: a list of JSON texts, or one. */
function eventsOf(message: string): Array<{
	type: string | null
	payload: unknown
}> {
	const data = JSON.parse(message) as {
		event: unknown
	}
	const entries = Array.isArray(data.event)
		? data.event
		: [
				data.event,
			]

	return entries.map((entry) => {
		const payload = typeof entry === 'string' ? JSON.parse(entry) : entry
		const type =
			payload && typeof payload === 'object' && 'type' in payload
				? String(
						(
							payload as {
								type: unknown
							}
						).type,
					)
				: null

		return {
			payload,
			type,
		}
	})
}

describe('native-molda conformance/realtime.json against the emulator', () => {
	let lambda: FakeLambda
	let running: RunningEmulator

	beforeAll(async () => {
		lambda = await startFakeLambda((event) => ({
			payload: {
				isAuthorized: String(event.authorizationToken).length > 0,
			},
		}))

		const file = testConfigurationFile()

		// The fixtures' API key is the one the guide shows.
		file.apis![0]!.apiKeys = [
			TEST_API_KEY,
			'da2-12345678901234567890123456',
		]
		running = await startTestEmulator({
			file,
			lambdaEndpoint: lambda.endpoint,
		})
	})

	afterAll(async () => {
		await running.stop()
		await lambda.close()
	})

	for (const fixture of conformance.subprotocols) {
		it(`decodes and accepts the subprotocols of "${fixture.name}"`, async () => {
			expect(fixture.protocols[0]).toBe('aws-appsync-event-ws')
			expect(decodeHeaderProtocol(fixture.protocols[1]!)).toEqual(
				fixture.headers,
			)

			const client = await RealtimeTestClient.connect(
				running.realtimeUrl,
				null,
				{
					protocols: fixture.protocols,
				},
			)

			expect(await client.initialize()).toMatchObject({
				type: 'connection_ack',
			})
			client.close()
		})
	}

	it('answers the client frames: connection_init → ack, subscribe → success, unsubscribe → success', async () => {
		const client = await RealtimeTestClient.connect(running.realtimeUrl, {
			Authorization: 'token-1',
			host: 'api.example.com',
		})
		const frame = (kind: string) =>
			conformance.frames.find((candidate) => candidate.kind === kind)!.frame

		client.send(frame('connection_init'))
		expect((await client.next()).type).toBe('connection_ack')

		const subscribe = frame('subscribe')

		client.send(subscribe)
		expect(await client.next()).toEqual({
			id: subscribe.id,
			type: 'subscribe_success',
		})
		expect(lambda.calls.at(-1)?.event).toMatchObject({
			authorizationToken: 'token-1',
			requestContext: {
				channel: subscribe.channel,
				channelNamespaceName: 'chat',
				operation: 'EVENT_SUBSCRIBE',
			},
		})

		client.send(frame('unsubscribe'))
		expect(await client.next()).toEqual({
			id: subscribe.id,
			type: 'unsubscribe_success',
		})
		client.close()
	})

	for (const fixture of conformance.events) {
		it(`delivers what the clients read for "${fixture.name}"`, async () => {
			const client = await RealtimeTestClient.connect(running.realtimeUrl, {
				Authorization: 'token-1',
			})

			await client.subscribe('s-1', '/chat/conversation/42', {
				Authorization: 'token-1',
			})

			// Publish the same payloads the fixture's server message carries.
			const sent = eventsOf(fixture.message).map((event) =>
				JSON.stringify(event.payload),
			)
			const response = await sendRaw(
				`${running.httpUrl}/event`,
				JSON.stringify({
					channel: '/chat/conversation/42',
					events: sent,
				}),
				{
					'x-api-key': TEST_API_KEY,
				},
			)

			// The chat namespace publishes with IAM only: API key refused.
			expect(response.status).toBe(401)

			const signed = await signedPublish({
				body: JSON.stringify({
					channel: '/chat/conversation/42',
					events: sent,
				}),
				url: `${running.httpUrl}/event`,
			})

			expect(signed.status).toBe(200)

			const read: unknown[] = []

			for (let index = 0; index < sent.length; index += 1) {
				const data = await client.next('data')

				expect(data.id).toBe('s-1')
				read.push(...eventsOf(JSON.stringify(data)))
			}

			expect(read).toEqual(fixture.events)
			client.close()
		})
	}
})
