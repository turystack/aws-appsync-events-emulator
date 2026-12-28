import { describe, expect, it } from 'vitest'

import { decodeHeaderProtocol } from '../../src/realtime/realtime-gateway.js'

const encode = (value: unknown) =>
	`header-${Buffer.from(JSON.stringify(value)).toString('base64url')}`

describe('decodeHeaderProtocol', () => {
	it('reads the base64url JSON of the authorization headers, padded or not', () => {
		const headers = {
			Authorization: 'token~?>',
			host: 'example.appsync-api.us-east-1.amazonaws.com',
		}

		expect(decodeHeaderProtocol(encode(headers))).toEqual(headers)
		expect(
			decodeHeaderProtocol(
				`header-${Buffer.from(JSON.stringify(headers)).toString('base64url')}`,
			),
		).toEqual(headers)
	})

	it.each([
		[
			'not the prefix',
			'aws-appsync-event-ws',
		],
		[
			'plain base64 characters',
			'header-eyJh+/==',
		],
		[
			'no JSON',
			`header-${Buffer.from('nope').toString('base64url')}`,
		],
		[
			'an array',
			encode([
				'a',
			]),
		],
		[
			'a non-string value',
			encode({
				host: 1,
			}),
		],
	])('refuses %s', (_name, protocol) => {
		expect(decodeHeaderProtocol(protocol)).toBeNull()
	})
})
