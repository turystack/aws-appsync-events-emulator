import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { LambdaInvoker } from '../../src/authorization/lambda-invoker.js'
import { parseAuthorizationHeader } from '../../src/signature/signature-v4.js'

const servers: Server[] = []

async function listen(handler: RequestListener): Promise<string> {
	const server = createServer(handler)

	servers.push(server)
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function invoker(endpoint: string, timeoutMilliseconds = 2_000) {
	return new LambdaInvoker(
		{
			accessKeyId: 'test',
			endpoint,
			secretAccessKey: 'test',
			timeoutMilliseconds,
		},
		'us-east-1',
	)
}

async function closeServers() {
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve())
					server.closeAllConnections()
				}),
		),
	)
}

describe('LambdaInvoker', () => {
	afterEach(closeServers)

	it('names the qualifier and signs for the region of the ARN', async () => {
		let url = ''
		let authorization: string | undefined
		const endpoint = await listen((request, response) => {
			url = request.url ?? ''
			authorization = request.headers.authorization
			response.end('{"isAuthorized":true}')
		})

		const result = await invoker(`${endpoint}/`).invoke(
			{
				functionName: 'authorizer',
				qualifier: 'live',
				region: 'sa-east-1',
			},
			{},
		)

		expect(result).toEqual({
			outcome: 'returned',
			payload: {
				isAuthorized: true,
			},
			status: 200,
		})
		expect(url).toBe(
			'/2015-03-31/functions/authorizer/invocations?Qualifier=live',
		)
		expect(parseAuthorizationHeader(authorization)).toMatchObject({
			region: 'sa-east-1',
			service: 'lambda',
		})
	})

	it('signs for the configured region when the function is a name, and reads an empty answer as null', async () => {
		let authorization: string | undefined
		const endpoint = await listen((request, response) => {
			authorization = request.headers.authorization
			response.end()
		})

		expect(
			await invoker(endpoint).invoke(
				{
					functionName: 'authorizer',
				},
				{},
			),
		).toEqual({
			outcome: 'returned',
			payload: null,
			status: 200,
		})
		expect(parseAuthorizationHeader(authorization)?.region).toBe('us-east-1')
	})

	it.each([
		[
			'an HTTP error',
			404,
			{},
			'Function not found',
			{
				detail: 'Function not found',
				reason: 'http_404',
			},
		],
		[
			'a function error',
			200,
			{
				'x-amz-function-error': 'Unhandled',
			},
			'{"errorMessage":"boom"}',
			{
				detail: 'Unhandled: {"errorMessage":"boom"}',
				reason: 'function_error',
			},
		],
		[
			'an answer that is no JSON',
			200,
			{},
			'<html>',
			{
				detail: '<html>',
				reason: 'bad_payload',
			},
		],
	])('reports %s', async (_name, status, headers, body, expected) => {
		const endpoint = await listen((_request, response) => {
			response.writeHead(status, headers)
			response.end(body)
		})

		expect(
			await invoker(endpoint).invoke(
				{
					functionName: 'authorizer',
				},
				{},
			),
		).toEqual({
			...expected,
			outcome: 'failed',
			status,
		})
	})

	it('tells a function that takes too long from an endpoint nobody listens on', async () => {
		const silentEndpoint = await listen(() => {})

		expect(
			await invoker(silentEndpoint, 50).invoke(
				{
					functionName: 'authorizer',
				},
				{},
			),
		).toMatchObject({
			outcome: 'failed',
			reason: 'timeout',
			status: null,
		})

		await closeServers()

		expect(
			await invoker(silentEndpoint).invoke(
				{
					functionName: 'authorizer',
				},
				{},
			),
		).toMatchObject({
			outcome: 'failed',
			reason: 'unreachable',
			status: null,
		})
	})
})
