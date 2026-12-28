import { createHash } from 'node:crypto'

import { Hash } from '@smithy/hash-node'
import { SignatureV4 } from '@smithy/signature-v4'
import { describe, expect, it } from 'vitest'

import {
	lowerCaseHeaders,
	parseAuthorizationHeader,
	signRequest,
	verifySignature,
} from '../../src/signature/signature-v4.js'

const credentials = {
	accessKeyId: 'test',
	secretAccessKey: 'test',
}
const now = new Date('2026-12-20T10:15:00Z')
const host = 'local.appsync-api.us-east-1.amazonaws.com'
const body = JSON.stringify({
	channel: '/user/usr-1',
	events: [
		'{"type":"notification.created"}',
	],
})

/** A publish signed by the AWS SDK's signer, as the publisher signs it. */
async function sdkSigned(
	signingCredentials = credentials,
	region = 'us-east-1',
	service = 'appsync',
) {
	const signer = new SignatureV4({
		credentials: signingCredentials,
		region,
		service,
		sha256: Hash.bind(null, 'sha256'),
	})
	const signed = await signer.sign(
		{
			body,
			headers: {
				'content-type': 'application/json',
				host,
			},
			hostname: host,
			method: 'POST',
			path: '/event',
			protocol: 'https:',
		},
		{
			signingDate: now,
		},
	)

	return lowerCaseHeaders(signed.headers as Record<string, string>)
}

function verify(
	headers: Record<string, string | string[] | undefined>,
	mode: 'off' | 'shape' | 'strict',
	overrides: Partial<Parameters<typeof verifySignature>[0]> = {},
) {
	return verifySignature({
		body,
		credentials: [
			credentials,
		],
		headers,
		maximumClockSkewSeconds: 900,
		method: 'POST',
		mode,
		now,
		path: '/event',
		region: 'us-east-1',
		service: 'appsync',
		...overrides,
	})
}

describe('verifySignature', () => {
	it('strict: accepts what the AWS SDK signs with the configured key', async () => {
		expect(verify(await sdkSigned(), 'strict')).toEqual({
			accessKeyId: 'test',
			valid: true,
		})
	})

	it('strict: refuses another secret, a changed body, an unknown key, another region', async () => {
		expect(
			verify(
				await sdkSigned({
					accessKeyId: 'test',
					secretAccessKey: 'wrong',
				}),
				'strict',
			),
		).toMatchObject({
			rejection: 'mismatch',
			valid: false,
		})
		expect(
			verify(await sdkSigned(), 'strict', {
				body: body.replace('usr-1', 'usr-2'),
			}),
		).toMatchObject({
			rejection: 'mismatch',
		})
		expect(
			verify(
				await sdkSigned({
					accessKeyId: 'other',
					secretAccessKey: 'test',
				}),
				'strict',
			),
		).toMatchObject({
			rejection: 'unknown_access_key',
		})
		expect(
			verify(await sdkSigned(credentials, 'eu-west-1'), 'strict'),
		).toMatchObject({
			rejection: 'mismatch',
		})
	})

	it('strict: refuses a date more than the skew away', async () => {
		expect(
			verify(await sdkSigned(), 'strict', {
				now: new Date(now.getTime() + 16 * 60 * 1000),
			}),
		).toMatchObject({
			rejection: 'expired',
		})
	})

	it('shape: takes any well-formed signature, even with another secret, and checks no crypto', async () => {
		expect(
			verify(
				await sdkSigned({
					accessKeyId: 'anything',
					secretAccessKey: 'wrong',
				}),
				'shape',
			),
		).toMatchObject({
			valid: true,
		})
	})

	it('shape: refuses no signature, another service, a missing x-amz-date, a bad header', async () => {
		expect(verify({}, 'shape')).toMatchObject({
			rejection: 'missing',
		})
		expect(
			verify(await sdkSigned(credentials, 'us-east-1', 'lambda'), 'shape'),
		).toMatchObject({
			rejection: 'malformed',
		})

		const { 'x-amz-date': _date, ...withoutDate } = await sdkSigned()

		expect(verify(withoutDate, 'shape')).toMatchObject({
			rejection: 'malformed',
		})
		expect(
			verify(
				{
					authorization: 'AWS4-HMAC-SHA256 Credential=test, Signature=abc',
					'x-amz-date': '20261220T101500Z',
				},
				'shape',
			),
		).toMatchObject({
			rejection: 'malformed',
		})
	})

	it('shape: refuses a date of another day than the scope, and an unsigned host', async () => {
		const headers = await sdkSigned()

		expect(
			verify(
				{
					...headers,
					'x-amz-date': '20261221T101500Z',
				},
				'shape',
			),
		).toMatchObject({
			detail: 'the credential scope date is not the x-amz-date day',
			rejection: 'malformed',
		})
		expect(
			verify(
				{
					...headers,
					authorization: String(headers.authorization).replace('host;', ''),
				},
				'shape',
			),
		).toMatchObject({
			detail: 'host is not among SignedHeaders',
			rejection: 'malformed',
		})
	})

	it('strict: refuses a declared payload hash that is not the one of the body', () => {
		const sign = (payloadHash: string, signedBody: string) =>
			signRequest({
				body: signedBody,
				credentials,
				date: now,
				headers: {
					'x-amz-content-sha256': payloadHash,
				},
				method: 'POST',
				region: 'us-east-1',
				service: 'appsync',
				url: new URL(`https://${host}/event`),
			})
		const hash = createHash('sha256').update(body).digest('hex')

		expect(verify(sign(hash, body), 'strict')).toMatchObject({
			valid: true,
		})
		expect(
			verify(sign(hash, body), 'strict', {
				body: `${body} `,
			}),
		).toMatchObject({
			detail: 'x-amz-content-sha256 is not the hash of the body',
			rejection: 'mismatch',
		})
	})

	it('off: takes anything', () => {
		expect(verify({}, 'off')).toEqual({
			valid: true,
		})
	})
})

describe('signRequest', () => {
	it('signs as the AWS SDK does (same canonical request, same signature)', async () => {
		const url = new URL(
			'http://floci:4566/2015-03-31/functions/my-function/invocations?Qualifier=live',
		)
		const ours = signRequest({
			body: '{"a":1}',
			credentials,
			date: now,
			headers: {
				'content-type': 'application/json',
				'x-amz-invocation-type': 'RequestResponse',
			},
			method: 'POST',
			region: 'us-east-1',
			service: 'lambda',
			url,
		})
		const signer = new SignatureV4({
			applyChecksum: false,
			credentials,
			region: 'us-east-1',
			service: 'lambda',
			sha256: Hash.bind(null, 'sha256'),
		})
		const sdk = await signer.sign(
			{
				body: '{"a":1}',
				headers: {
					'content-type': 'application/json',
					host: url.host,
					'x-amz-invocation-type': 'RequestResponse',
				},
				hostname: url.hostname,
				method: 'POST',
				path: url.pathname,
				port: Number(url.port),
				protocol: url.protocol,
				query: {
					Qualifier: 'live',
				},
			},
			{
				signingDate: now,
			},
		)

		expect(ours.authorization).toBe(sdk.headers.authorization)
		expect(parseAuthorizationHeader(ours.authorization)).toMatchObject({
			accessKeyId: 'test',
			region: 'us-east-1',
			service: 'lambda',
		})
	})

	it.each([
		[
			'reserved characters and repeated parameters',
			"/a(b)/it's",
			{
				Filter: 'x',
				filter: [
					'b!*',
					'B',
					'a',
				],
			},
		],
		[
			'a trailing slash',
			'/event/',
			{},
		],
		[
			'dot segments',
			'/a/./../event',
			{},
		],
		[
			'the root',
			'/',
			{},
		],
	])('strict: agrees with the AWS SDK on %s', async (_name, path, query) => {
		const signer = new SignatureV4({
			credentials,
			region: 'us-east-1',
			service: 'appsync',
			sha256: Hash.bind(null, 'sha256'),
		})
		const signed = await signer.sign(
			{
				body,
				headers: {
					host,
				},
				hostname: host,
				method: 'POST',
				path,
				protocol: 'https:',
				query,
			},
			{
				signingDate: now,
			},
		)
		const parameters = new URLSearchParams()

		for (const [key, values] of Object.entries(query)) {
			for (const value of [
				values,
			].flat()) {
				parameters.append(key, value)
			}
		}

		expect(
			verify(signed.headers, 'strict', {
				path,
				query: parameters,
			}),
		).toMatchObject({
			valid: true,
		})
	})

	it('adds the session token and verifies in strict mode', () => {
		const url = new URL(
			'https://local.appsync-api.us-east-1.amazonaws.com/event',
		)
		const headers = signRequest({
			body,
			credentials: {
				...credentials,
				sessionToken: 'session',
			},
			date: now,
			headers: {
				'content-type': 'application/json',
			},
			method: 'POST',
			region: 'us-east-1',
			service: 'appsync',
			url,
		})

		expect(headers['x-amz-security-token']).toBe('session')
		expect(verify(headers, 'strict')).toMatchObject({
			valid: true,
		})
	})
})
