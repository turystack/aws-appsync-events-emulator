import { describe, expect, it } from 'vitest'

import {
	type EmulatorConfiguration,
	loadConfiguration,
} from '../../src/configuration/emulator-configuration.js'
import { ApiResolver, hostnameOf } from '../../src/routing/api-resolver.js'

function configuration(mode: 'host' | 'single'): EmulatorConfiguration {
	return loadConfiguration(
		{
			API_ROUTING: mode,
		},
		{
			apis: [
				'first',
				'second',
			].map((apiId) => ({
				apiId,
				channelNamespaces: [
					{
						name: 'default',
					},
				],
				eventConfig: {
					authProviders: [
						{
							authType: 'API_KEY',
						},
					],
					connectionAuthModes: [
						{
							authType: 'API_KEY',
						},
					],
					defaultPublishAuthModes: [
						{
							authType: 'API_KEY',
						},
					],
					defaultSubscribeAuthModes: [
						{
							authType: 'API_KEY',
						},
					],
				},
			})),
		},
	)
}

describe('ApiResolver', () => {
	it('maps any host to the first API in single mode', () => {
		const resolver = new ApiResolver(configuration('single'))

		expect(resolver.resolve('anything:1234')?.apiId).toBe('first')
		expect(resolver.resolve(undefined)?.apiId).toBe('first')
	})

	it('reads the API id from the AppSync hosts in host mode', () => {
		const resolver = new ApiResolver(configuration('host'))

		expect(
			resolver.resolve('second.appsync-api.us-east-1.amazonaws.com')?.apiId,
		).toBe('second')
		expect(
			resolver.resolve(
				'second.appsync-realtime-api.us-east-1.amazonaws.com:443',
			)?.apiId,
		).toBe('second')
		expect(resolver.resolve('first.appsync-api.localhost:4580')?.apiId).toBe(
			'first',
		)
		expect(
			resolver.resolve('second.appsync-api.eu-west-1.amazonaws.com'),
		).toBeUndefined()
		expect(resolver.resolve('third.appsync-api.localhost')).toBeUndefined()
		expect(resolver.resolve('localhost:4580')).toBeUndefined()
	})

	it('tries each host in turn (the socket host, then the authorization host)', () => {
		const resolver = new ApiResolver(configuration('host'))

		expect(
			resolver.resolve('localhost:4580', 'second.appsync-api.localhost')?.apiId,
		).toBe('second')
	})

	it('tells API hosts apart for the proxy', () => {
		const resolver = new ApiResolver(configuration('single'))

		expect(resolver.isApiHost('x.appsync-api.us-east-1.amazonaws.com')).toBe(
			true,
		)
		expect(resolver.isApiHost('api.stripe.com')).toBe(false)
	})
})

describe('hostnameOf', () => {
	it('drops the port', () => {
		expect(hostnameOf('a.b:443')).toBe('a.b')
		expect(hostnameOf('[::1]:443')).toBe('::1')
		expect(hostnameOf('a.b')).toBe('a.b')
		expect(hostnameOf(undefined)).toBe('')
	})
})
