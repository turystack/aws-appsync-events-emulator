import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { ProxyAgent, fetch as undiciFetch } from 'undici'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// The sibling package's own sources: the publisher the API and workers run,
// and the authorizer the workers bundle as the Lambda.
import {
	AppSyncRealtimePublisher,
	RealtimePublishError,
} from '../../../nestjs-notifications/src/realtime/appsync.realtime.publisher.js'
import { createRealtimeAuthorizer } from '../../../nestjs-notifications/src/realtime/realtime.authorizer.js'
import {
	realtimeChannel,
	userRealtimeChannel,
} from '../../../nestjs-notifications/src/realtime/realtime.publisher.js'
import { generateTestCertificate } from '../support/certificate.js'
import {
	type RunningEmulator,
	startTestEmulator,
} from '../support/emulator-fixture.js'
import { type FakeLambda, startFakeLambda } from '../support/fake-lambda.js'
import { RealtimeTestClient } from '../support/realtime-client.js'

const execFileAsync = promisify(execFile)

/** The endpoint the app keeps: AWS-shaped, so the publisher reads its region. */
const ENDPOINT = 'https://testapi.appsync-api.us-east-1.amazonaws.com/event'
const SESSIONS: Record<string, string> = {
	'session-of-usr-1': 'usr_1',
	'session-of-usr-2': 'usr_2',
}

/** The fake Invoke endpoint, running the lib's real authorizer. */
function startAuthorizerLambda(): Promise<FakeLambda> {
	const handler = createRealtimeAuthorizer({
		authorizeSubscribe: async ({ channel, user_id }) =>
			user_id === 'usr_1' && channel === '/chat/conversation/cnv-1',
		verifyToken: async (token) =>
			SESSIONS[token]
				? {
						user_id: SESSIONS[token] as string,
					}
				: null,
	})

	return startFakeLambda(async (event) => ({
		payload: await handler(event),
	}))
}

describe('@turystack/nestjs-notifications realtime against the emulator on plain HTTP (the default setup)', () => {
	let lambda: FakeLambda
	let running: RunningEmulator

	beforeAll(async () => {
		lambda = await startAuthorizerLambda()
		// HTTP only: no HTTPS listener, no proxy, no certificate.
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

	/** The publisher as `NotificationsModule` builds it from the app's `.env`. */
	function publisher(region: string) {
		return new AppSyncRealtimePublisher({
			credentials: {
				accessKeyId: 'test',
				secretAccessKey: 'test',
			},
			endpoint: `${running.httpUrl}/event`,
			namespaces: [
				'user',
				'chat',
			],
			region,
		})
	}

	async function subscriber(token: string): Promise<RealtimeTestClient> {
		const client = await RealtimeTestClient.connect(running.realtimeUrl, {
			Authorization: token,
		})

		await client.initialize()

		return client
	}

	it('the event published to http://…/event with REALTIME_EVENTS_REGION reaches the socket, signed and checked strictly', async () => {
		const client = await subscriber('session-of-usr-1')

		expect(
			await client.subscribe('inbox', userRealtimeChannel('usr_1'), {
				Authorization: 'session-of-usr-1',
			}),
		).toMatchObject({
			type: 'subscribe_success',
		})

		await publisher('us-east-1').publish({
			channel: userRealtimeChannel('usr_1'),
			event: {
				notification_id: 'ntf_1',
				type: 'notification.created',
			},
		})

		expect(JSON.parse((await client.next('data')).event)).toEqual({
			notification_id: 'ntf_1',
			type: 'notification.created',
		})
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				channel: '/user/usr-1',
				event: 'publish',
				mode: 'AWS_IAM',
				reached: 1,
			}),
		)
		expect(running.logs).not.toContainEqual(
			expect.objectContaining({
				event: 'proxy_connect',
			}),
		)
		client.close()
	})

	it('a publish signed for another region is refused, as AppSync refuses it', async () => {
		await expect(
			publisher('eu-west-1').publish({
				channel: userRealtimeChannel('usr_1'),
				event: {
					type: 'x',
				},
			}),
		).rejects.toBeInstanceOf(RealtimePublishError)
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				reason: expect.stringContaining(
					'signed for region eu-west-1, the API is in us-east-1',
				),
			}),
		)
	})

	it('without REALTIME_EVENTS_REGION the publisher refuses the host it cannot read a region from', () => {
		expect(
			() =>
				new AppSyncRealtimePublisher({
					endpoint: `${running.httpUrl}/event`,
				}),
		).toThrow(/set REALTIME_EVENTS_REGION/)
	})

	it('a separate Node process publishes with only the three variables, no proxy and no extra CA', async () => {
		const client = await subscriber('session-of-usr-2')

		await client.subscribe('inbox', '/user/usr-2', {
			Authorization: 'session-of-usr-2',
		})

		// The published build of the sibling package, as an app imports it,
		// with the SDK's default credential chain reading the environment.
		const realtimeModule = fileURLToPath(
			new URL(
				'../../../nestjs-notifications/dist/realtime.js',
				import.meta.url,
			),
		)
		const script = `
			const { createRealtimePublisher } = await import(${JSON.stringify(realtimeModule)})
			const publisher = createRealtimePublisher({
				endpoint: process.env.REALTIME_EVENTS_ENDPOINT,
				namespaces: process.env.REALTIME_EVENTS_NAMESPACES.split(','),
				region: process.env.REALTIME_EVENTS_REGION,
			})
			await publisher.publish({ channel: '/user/usr-2', event: { type: 'from.child' } })
			console.log('published')
		`
		const { stdout } = await execFileAsync(
			process.execPath,
			[
				'--input-type=module',
				'--eval',
				script,
			],
			{
				env: {
					AWS_ACCESS_KEY_ID: 'test',
					AWS_CONFIG_FILE: '/dev/null',
					AWS_EC2_METADATA_DISABLED: 'true',
					AWS_SECRET_ACCESS_KEY: 'test',
					AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
					PATH: process.env.PATH ?? '',
					REALTIME_EVENTS_ENDPOINT: `${running.httpUrl}/event`,
					REALTIME_EVENTS_NAMESPACES: 'user,chat',
					REALTIME_EVENTS_REGION: 'us-east-1',
				},
			},
		)

		expect(stdout.trim()).toBe('published')
		expect(JSON.parse((await client.next('data')).event)).toEqual({
			type: 'from.child',
		})
		client.close()
	})
})

describe('@turystack/nestjs-notifications realtime against the emulator through the CONNECT proxy (optional setup)', () => {
	const certificate = generateTestCertificate()
	let lambda: FakeLambda
	let running: RunningEmulator
	let proxyUrl: string

	beforeAll(async () => {
		lambda = await startAuthorizerLambda()
		running = await startTestEmulator({
			environment: {
				HTTPS_PORT: '0',
				PROXY_PASSTHROUGH: 'false',
				PROXY_PORT: '0',
				SIGV4_CREDENTIALS: 'test:test',
				SIGV4_VERIFY: 'strict',
				TLS_CERTIFICATE_FILE: certificate.certificateFile,
				TLS_KEY_FILE: certificate.keyFile,
			},
			lambdaEndpoint: lambda.endpoint,
		})
		proxyUrl = `http://127.0.0.1:${running.emulator.ports.proxy}`
	})

	afterAll(async () => {
		await running.stop()
		await lambda.close()
	})

	/** The publisher as `NotificationsModule` builds it, its fetch through the proxy. */
	function publisher(namespaces?: string[]) {
		const agent = new ProxyAgent({
			requestTls: {
				ca: certificate.certificate,
			},
			uri: proxyUrl,
		})

		return new AppSyncRealtimePublisher({
			credentials: {
				accessKeyId: 'test',
				secretAccessKey: 'test',
			},
			endpoint: ENDPOINT,
			fetch: ((input: string | URL, init?: RequestInit) =>
				undiciFetch(input, {
					...(init as object),
					dispatcher: agent,
				})) as unknown as typeof fetch,
			...(namespaces && {
				namespaces,
			}),
		})
	}

	async function subscriber(token: string): Promise<RealtimeTestClient> {
		// wss on the HTTPS listener, as the native apps connect.
		const client = await RealtimeTestClient.connect(
			`wss://127.0.0.1:${running.emulator.ports.https}/event/realtime`,
			{
				Authorization: token,
				host: 'testapi.appsync-api.us-east-1.amazonaws.com',
			},
			{
				ca: certificate.certificate,
			},
		)

		await client.initialize()

		return client
	}

	it('the published event reaches the person’s socket, signed and checked strictly', async () => {
		const client = await subscriber('session-of-usr-1')

		expect(
			await client.subscribe('inbox', userRealtimeChannel('usr_1'), {
				Authorization: 'Bearer session-of-usr-1',
			}),
		).toMatchObject({
			type: 'subscribe_success',
		})

		await publisher([
			'user',
			'chat',
		]).publish({
			channel: userRealtimeChannel('usr_1'),
			event: {
				notification_id: 'ntf_1',
				type: 'notification.created',
			},
		})

		const data = await client.next('data')

		expect(data.id).toBe('inbox')
		expect(JSON.parse(data.event)).toEqual({
			notification_id: 'ntf_1',
			type: 'notification.created',
		})
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				channel: '/user/usr-1',
				event: 'publish',
				mode: 'AWS_IAM',
				reached: 1,
			}),
		)
		expect(running.logs).toContainEqual(
			expect.objectContaining({
				event: 'proxy_connect',
				host: 'testapi.appsync-api.us-east-1.amazonaws.com',
				intercepted: true,
			}),
		)
		client.close()
	})

	it('the lib’s authorizer decides: own user channel and an allowed room only', async () => {
		const client = await subscriber('session-of-usr-1')
		const authorization = {
			Authorization: 'session-of-usr-1',
		}
		const answer = async (id: string, channel: string) =>
			(await client.subscribe(id, channel, authorization)).type

		expect(await answer('own', '/user/usr-1')).toBe('subscribe_success')
		expect(await answer('other', '/user/usr-2')).toBe('subscribe_error')
		expect(await answer('wildcard', '/user/*')).toBe('subscribe_error')
		expect(
			await answer('room', realtimeChannel('chat', 'conversation', 'cnv_1')),
		).toBe('subscribe_success')
		expect(
			await answer(
				'foreign-room',
				realtimeChannel('chat', 'conversation', 'cnv_2'),
			),
		).toBe('subscribe_error')

		await publisher().publish({
			channel: realtimeChannel('chat', 'conversation', 'cnv_1'),
			event: {
				message_id: 'msg_1',
				type: 'message.created',
			},
		})
		expect(JSON.parse((await client.next('data')).event)).toEqual({
			message_id: 'msg_1',
			type: 'message.created',
		})
		client.close()
	})

	it('the lib’s authorizer refuses a connect without a session', async () => {
		const client = await RealtimeTestClient.connect(running.realtimeUrl, {
			Authorization: 'expired-session',
		})

		client.send({
			type: 'connection_init',
		})
		expect((await client.next('connection_error')).errors[0].errorType).toBe(
			'UnauthorizedException',
		)
	})

	it('a client cannot publish: the namespaces publish with IAM only', async () => {
		const client = await subscriber('session-of-usr-1')

		client.send({
			authorization: {
				Authorization: 'session-of-usr-1',
			},
			channel: '/user/usr-2',
			events: [
				'{"type":"forged"}',
			],
			id: 'forge',
			type: 'publish',
		})
		expect((await client.next('publish_error')).errors[0].errorType).toBe(
			'UnauthorizedException',
		)
		client.close()
	})

	it('the publisher surfaces the emulator’s refusals as AppSync’s', async () => {
		await expect(
			publisher().publish({
				channel: '/nowhere/x',
				event: {
					type: 'x',
				},
			}),
		).rejects.toMatchObject({
			name: 'http_401',
		})
		await expect(
			publisher([
				'user',
			]).publish({
				channel: '/chat/x',
				event: {
					type: 'x',
				},
			}),
		).rejects.toBeInstanceOf(RealtimePublishError)
	})

	it('a separate Node process publishes with only environment variables (NODE_USE_ENV_PROXY, HTTPS_PROXY, NODE_EXTRA_CA_CERTS)', async () => {
		const client = await subscriber('session-of-usr-2')

		await client.subscribe('inbox', '/user/usr-2', {
			Authorization: 'session-of-usr-2',
		})

		// The published build of the sibling package, as an app imports it,
		// with the SDK's default credential chain reading the environment.
		const realtimeModule = fileURLToPath(
			new URL(
				'../../../nestjs-notifications/dist/realtime.js',
				import.meta.url,
			),
		)
		const script = `
			const { createRealtimePublisher } = await import(${JSON.stringify(realtimeModule)})
			const publisher = createRealtimePublisher({
				endpoint: process.env.REALTIME_EVENTS_ENDPOINT,
				namespaces: process.env.REALTIME_EVENTS_NAMESPACES.split(','),
			})
			await publisher.publish({ channel: '/user/usr-2', event: { type: 'from.child' } })
			console.log('published')
		`
		const { stdout } = await execFileAsync(
			process.execPath,
			[
				'--input-type=module',
				'--eval',
				script,
			],
			{
				env: {
					AWS_ACCESS_KEY_ID: 'test',
					AWS_CONFIG_FILE: '/dev/null',
					AWS_EC2_METADATA_DISABLED: 'true',
					AWS_SECRET_ACCESS_KEY: 'test',
					AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
					HTTPS_PROXY: proxyUrl,
					NODE_EXTRA_CA_CERTS: certificate.certificateFile,
					NODE_USE_ENV_PROXY: '1',
					PATH: process.env.PATH ?? '',
					REALTIME_EVENTS_ENDPOINT: ENDPOINT,
					REALTIME_EVENTS_NAMESPACES: 'user,chat',
				},
			},
		)

		expect(stdout.trim()).toBe('published')
		expect(JSON.parse((await client.next('data')).event)).toEqual({
			type: 'from.child',
		})
		client.close()
	})
})
