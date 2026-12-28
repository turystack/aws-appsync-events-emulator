import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { AuthorizationService } from '../../src/authorization/authorization-service.js'
import { LambdaAuthorizer } from '../../src/authorization/lambda-authorizer.js'
import { LambdaInvoker } from '../../src/authorization/lambda-invoker.js'
import {
	type ApiConfiguration,
	loadConfiguration,
} from '../../src/configuration/emulator-configuration.js'
import { silentLogger } from '../../src/logging/logger.js'
import { signRequest } from '../../src/signature/signature-v4.js'
import {
	TEST_API_KEY,
	testConfigurationFile,
} from '../support/emulator-fixture.js'
import { type FakeLambda, startFakeLambda } from '../support/fake-lambda.js'

const openChannel = {
	namespace: 'open',
	path: '/open/a',
	segments: [
		'open',
		'a',
	],
	wildcard: false,
}
const signedRequest = {
	body: '{}',
	method: 'POST',
	path: '/event',
}

describe('AuthorizationService', () => {
	let lambda: FakeLambda

	beforeEach(async () => {
		lambda = await startFakeLambda(() => ({
			payload: {
				isAuthorized: false,
				ttlOverride: 60,
			},
		}))
	})

	afterEach(() => lambda.close())

	function service(mode: 'off' | 'shape' | 'strict') {
		const configuration = loadConfiguration(
			{
				LAMBDA_ENDPOINT: lambda.endpoint,
				SIGV4_VERIFY: mode,
			},
			testConfigurationFile(),
		)

		return {
			api: configuration.apis[0] as ApiConfiguration,
			service: new AuthorizationService(
				configuration,
				new LambdaAuthorizer(
					new LambdaInvoker(configuration.lambda, configuration.region),
					configuration.accountId,
					silentLogger,
				),
			),
		}
	}

	it('strict: refuses a signature older than the allowed skew as expired', async () => {
		const strict = service('strict')
		const headers = signRequest({
			body: signedRequest.body,
			credentials: {
				accessKeyId: 'test',
				secretAccessKey: 'test',
			},
			date: new Date(Date.now() - 60 * 60 * 1000),
			headers: {},
			method: signedRequest.method,
			region: 'us-east-1',
			service: 'appsync',
			url: new URL('http://localhost/event'),
		})

		expect(
			await strict.service.authorize({
				api: strict.api,
				channel: openChannel,
				headers,
				operation: 'EVENT_PUBLISH',
				signedRequest,
			}),
		).toMatchObject({
			authorized: false,
			errorType: 'InvalidSignatureException',
			message: expect.stringMatching(/^Signature expired: x-amz-date /),
			mode: 'AWS_IAM',
			status: 403,
		})
	})

	it('off: lets an unsigned publish through an IAM mode', async () => {
		const off = service('off')

		expect(
			await off.service.authorize({
				api: off.api,
				channel: openChannel,
				headers: {},
				operation: 'EVENT_PUBLISH',
				signedRequest,
			}),
		).toEqual({
			authorized: true,
			mode: 'AWS_IAM',
		})
	})

	it('says in the reason that a refusal came from the cache', async () => {
		const { api, service: authorizationService } = service('shape')
		const connect = () =>
			authorizationService.authorize({
				api,
				headers: {
					Authorization: 'refused',
					'x-forwarded-for': [
						'10.0.0.1',
						'10.0.0.2',
					],
					'x-trace': undefined,
				},
				operation: 'EVENT_CONNECT',
				signedRequest,
			})
		const first = await connect()
		const second = await connect()

		expect(first).toMatchObject({
			authorized: false,
			mode: 'AWS_LAMBDA',
			reason: expect.not.stringContaining('(cached)'),
			status: 401,
		})
		expect(second).toMatchObject({
			authorized: false,
			reason: expect.stringMatching(/ \(cached\)$/),
		})
		expect(lambda.calls).toHaveLength(1)
		expect(lambda.calls[0]?.event.requestHeaders).toEqual({
			Authorization: 'refused',
			'x-forwarded-for': '10.0.0.1,10.0.0.2',
		})
	})

	it('knows no API key of an API that declares none', async () => {
		const { api, service: authorizationService } = service('shape')
		const { apiKeys: _apiKeys, ...withoutKeys } = api

		expect(
			await authorizationService.authorize({
				api: withoutKeys,
				channel: openChannel,
				headers: {
					'x-api-key': TEST_API_KEY,
				},
				operation: 'EVENT_PUBLISH',
				signedRequest,
			}),
		).toMatchObject({
			authorized: false,
			mode: 'API_KEY',
			reason: 'api_key_unknown',
		})
	})
})
