import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
	ConfigurationError,
	loadConfiguration,
} from '../../src/configuration/emulator-configuration.js'
import { testConfigurationFile } from '../support/emulator-fixture.js'

describe('loadConfiguration', () => {
	it('builds the single API from the environment with the infra defaults', () => {
		const configuration = loadConfiguration({
			LAMBDA_AUTHORIZER_FUNCTION:
				'arn:aws:lambda:us-east-1:000000000000:function:e2e-app-realtime-authorizer-fn',
			NAMESPACES: 'user, chat',
		})

		expect(configuration.apis).toEqual([
			{
				apiId: 'local',
				channelNamespaces: [
					{
						name: 'user',
					},
					{
						name: 'chat',
					},
				],
				eventConfig: {
					authProviders: [
						{
							authType: 'AWS_LAMBDA',
							lambdaAuthorizerConfig: {
								authorizerUri:
									'arn:aws:lambda:us-east-1:000000000000:function:e2e-app-realtime-authorizer-fn',
							},
						},
						{
							authType: 'AWS_IAM',
						},
					],
					connectionAuthModes: [
						{
							authType: 'AWS_LAMBDA',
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
		])
		expect(configuration).toMatchObject({
			accountId: '000000000000',
			lambda: {
				accessKeyId: 'test',
				endpoint: 'http://localhost:4566',
				secretAccessKey: 'test',
				timeoutMilliseconds: 10_000,
			},
			ports: {
				http: 4580,
			},
			realtime: {
				connectionDenial: 'frame',
				connectionTimeoutMilliseconds: 300_000,
				dataEventFormat: 'string',
				keepAliveIntervalMilliseconds: 60_000,
			},
			region: 'us-east-1',
			routing: {
				mode: 'single',
			},
			signatureVerification: {
				mode: 'shape',
			},
		})
	})

	it('reads every setting from the environment', () => {
		const configuration = loadConfiguration({
			ACCOUNT_ID: '111122223333',
			API_ID: 'abc123',
			API_KEYS: 'da2-one,da2-two',
			API_ROUTING: 'host',
			CONNECTION_AUTH_MODES: 'API_KEY',
			CONNECTION_DENIAL: 'http',
			CONNECTION_TIMEOUT_MILLISECONDS: '1000',
			DATA_EVENT_FORMAT: 'array',
			HOST_TEMPLATES: '{apiId}.events.test',
			HTTP_PORT: '1',
			KEEP_ALIVE_INTERVAL_MILLISECONDS: '50',
			LAMBDA_ENDPOINT: 'http://floci:4566',
			NAMESPACES: 'default',
			PUBLISH_AUTH_MODES: 'API_KEY',
			REGION: 'eu-west-1',
			SIGV4_CREDENTIALS: 'key:secret,other:value',
			SIGV4_VERIFY: 'strict',
			SUBSCRIBE_AUTH_MODES: 'API_KEY',
		})

		expect(configuration).toMatchObject({
			accountId: '111122223333',
			apis: [
				{
					apiId: 'abc123',
					apiKeys: [
						'da2-one',
						'da2-two',
					],
				},
			],
			lambda: {
				endpoint: 'http://floci:4566',
			},
			ports: {
				http: 1,
			},
			realtime: {
				connectionDenial: 'http',
				connectionTimeoutMilliseconds: 1000,
				dataEventFormat: 'array',
				keepAliveIntervalMilliseconds: 50,
			},
			region: 'eu-west-1',
			routing: {
				hostTemplates: [
					'{apiId}.events.test',
				],
				mode: 'host',
			},
			signatureVerification: {
				credentials: [
					{
						accessKeyId: 'key',
						secretAccessKey: 'secret',
					},
					{
						accessKeyId: 'other',
						secretAccessKey: 'value',
					},
				],
				mode: 'strict',
			},
		})
	})

	it('reads CONFIG_FILE and lets the environment override it, the authorizer included', () => {
		const directory = mkdtempSync(path.join(tmpdir(), 'emulator-config-'))
		const file = path.join(directory, 'config.json')

		writeFileSync(
			file,
			JSON.stringify({
				...testConfigurationFile(),
				region: 'sa-east-1',
			}),
		)

		const configuration = loadConfiguration({
			CONFIG_FILE: file,
			LAMBDA_AUTHORIZER_FUNCTION: 'e2e-authorizer',
			REGION: 'us-east-2',
		})

		expect(configuration.region).toBe('us-east-2')
		expect(
			configuration.apis[0]?.eventConfig.authProviders.find(
				(provider) => provider.authType === 'AWS_LAMBDA',
			)?.lambdaAuthorizerConfig?.authorizerUri,
		).toBe('e2e-authorizer')
	})

	it('leaves the given file as it was when the environment names the authorizer', () => {
		const file = testConfigurationFile()
		const before = JSON.stringify(file)

		loadConfiguration(
			{
				LAMBDA_AUTHORIZER_FUNCTION: 'other-authorizer',
			},
			file,
		)
		expect(JSON.stringify(file)).toBe(before)
	})

	it('names every problem at once', () => {
		let error: unknown

		try {
			loadConfiguration({
				CONNECTION_DENIAL: 'maybe',
				DATA_EVENT_FORMAT: 'xml',
				HTTP_PORT: 'eighty',
				HTTPS_PORT: '443',
				NAMESPACES: 'user,bad_name',
				SIGV4_VERIFY: 'loose',
			})
		} catch (caught) {
			error = caught
		}

		expect(error).toBeInstanceOf(ConfigurationError)
		expect((error as ConfigurationError).problems).toEqual(
			expect.arrayContaining([
				'HTTP_PORT must be a non-negative integer, got "eighty"',
				'SIGV4_VERIFY must be strict, shape or off',
				'DATA_EVENT_FORMAT must be string or array',
				'CONNECTION_DENIAL must be frame or http',
				'HTTPS_PORT needs TLS_CERTIFICATE_FILE and TLS_KEY_FILE',
				'api local: AWS_LAMBDA needs the authorizer function (LAMBDA_AUTHORIZER_FUNCTION or lambdaAuthorizerConfig.authorizerUri)',
				'api local: namespace "bad_name" must be 1 to 50 letters, digits and dashes, no dash at either end',
			]),
		)
	})

	it('refuses no API, a mode without its provider, an out-of-range TTL', () => {
		expect(() => loadConfiguration({})).toThrow(/no API/)

		const file = testConfigurationFile()
		const api = file.apis![0]!

		api.eventConfig.defaultSubscribeAuthModes = [
			{
				authType: 'API_KEY',
			},
		]
		api.eventConfig.authProviders = [
			{
				authType: 'AWS_IAM',
			},
			{
				authType: 'AWS_LAMBDA',
				lambdaAuthorizerConfig: {
					authorizerResultTtlInSeconds: 4000,
					authorizerUri: 'fn',
				},
			},
		]

		expect(() => loadConfiguration({}, file)).toThrow(
			/authorizerResultTtlInSeconds must be 0 to 3600[\s\S]*defaultSubscribeAuthModes names API_KEY, which is not among authProviders/,
		)
	})
})
