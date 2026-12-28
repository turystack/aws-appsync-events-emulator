import { Hash } from '@smithy/hash-node'
import { SignatureV4 } from '@smithy/signature-v4'

import {
	type ConfigurationFile,
	loadConfiguration,
} from '../../src/configuration/emulator-configuration.js'
import type { LogEvent } from '../../src/logging/logger.js'
import { AppSyncEventsEmulator } from '../../src/server/emulator.js'

export const TEST_API_ID = 'testapi'
export const TEST_API_KEY = 'da2-testkey0000000000000000'
export const TEST_FUNCTION_ARN =
	'arn:aws:lambda:us-east-1:000000000000:function:test-realtime-authorizer'

/**
 * The API the tests drive, shaped as `@turystack/infra` creates it — IAM
 * publishes, the Lambda connects and subscribes — plus `open`, a namespace
 * an API key publishes and subscribes to.
 */
export function testConfigurationFile(
	overrides: ConfigurationFile = {},
): ConfigurationFile {
	return {
		apis: [
			{
				apiId: TEST_API_ID,
				apiKeys: [
					TEST_API_KEY,
				],
				channelNamespaces: [
					{
						name: 'user',
					},
					{
						name: 'chat',
					},
					{
						name: 'open',
						publishAuthModes: [
							{
								authType: 'API_KEY',
							},
							{
								authType: 'AWS_IAM',
							},
						],
						subscribeAuthModes: [
							{
								authType: 'API_KEY',
							},
						],
					},
				],
				eventConfig: {
					authProviders: [
						{
							authType: 'AWS_IAM',
						},
						{
							authType: 'AWS_LAMBDA',
							lambdaAuthorizerConfig: {
								authorizerUri: TEST_FUNCTION_ARN,
							},
						},
						{
							authType: 'API_KEY',
						},
					],
					connectionAuthModes: [
						{
							authType: 'AWS_LAMBDA',
						},
						{
							authType: 'API_KEY',
						},
					],
					defaultPublishAuthModes: [
						{
							authType: 'AWS_IAM',
						},
					],
					defaultSubscribeAuthModes: [
						{
							authType: 'AWS_LAMBDA',
						},
					],
				},
			},
		],
		...overrides,
	}
}

export type LogLine = {
	event: LogEvent
	[field: string]: unknown
}

export type RunningEmulator = {
	emulator: AppSyncEventsEmulator
	httpUrl: string
	realtimeUrl: string
	logs: LogLine[]
	stop(): Promise<void>
}

/** An emulator on free ports of 127.0.0.1, logging into `logs`. */
export async function startTestEmulator(input: {
	lambdaEndpoint: string
	environment?: Record<string, string>
	file?: ConfigurationFile
}): Promise<RunningEmulator> {
	const configuration = loadConfiguration(
		{
			BIND_ADDRESS: '127.0.0.1',
			HTTP_PORT: '0',
			LAMBDA_ENDPOINT: input.lambdaEndpoint,
			...input.environment,
		},
		input.file ?? testConfigurationFile(),
	)
	const logs: LogLine[] = []
	const emulator = new AppSyncEventsEmulator(configuration, {
		logger: {
			log(event, fields) {
				logs.push({
					event,
					...fields,
				})
			},
		},
	})
	const ports = await emulator.start()

	return {
		emulator,
		httpUrl: `http://127.0.0.1:${ports.http}`,
		logs,
		realtimeUrl: `ws://127.0.0.1:${ports.http}/event/realtime`,
		stop: () => emulator.stop(),
	}
}

/**
 * Signs an HTTP publish with the AWS SDK's own signer (not the emulator's),
 * for the host the request names.
 */
export async function signedPublish(input: {
	url: string
	host?: string
	body: string
	credentials?: {
		accessKeyId: string
		secretAccessKey: string
	}
	region?: string
	extraHeaders?: Record<string, string>
}): Promise<Response> {
	const url = new URL(input.url)
	const host = input.host ?? url.host
	const signer = new SignatureV4({
		credentials: input.credentials ?? {
			accessKeyId: 'test',
			secretAccessKey: 'test',
		},
		region: input.region ?? 'us-east-1',
		service: 'appsync',
		sha256: Hash.bind(null, 'sha256'),
	})
	const signed = await signer.sign({
		body: input.body,
		headers: {
			'content-type': 'application/json',
			host,
			...input.extraHeaders,
		},
		hostname: host,
		method: 'POST',
		path: url.pathname,
		protocol: url.protocol,
	})

	return sendRaw(
		input.url,
		input.body,
		signed.headers as Record<string, string>,
	)
}

/**
 * A POST through node:http, so a signed `Host` other than the socket's
 * address is sent as is (fetch would replace it).
 */
export async function sendRaw(
	target: string,
	body: string,
	headers: Record<string, string>,
): Promise<Response> {
	const { request } = await import('node:http')
	const url = new URL(target)

	return new Promise((resolve, reject) => {
		const outgoing = request(
			{
				headers: {
					...headers,
					'content-length': Buffer.byteLength(body),
				},
				host: url.hostname,
				method: 'POST',
				path: url.pathname,
				port: url.port,
			},
			(incoming) => {
				const chunks: Buffer[] = []

				incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
				incoming.on('end', () =>
					resolve(
						new Response(Buffer.concat(chunks), {
							headers: incoming.headers as Record<string, string>,
							status: incoming.statusCode ?? 0,
						}),
					),
				)
			},
		)

		outgoing.on('error', reject)
		outgoing.end(body)
	})
}
