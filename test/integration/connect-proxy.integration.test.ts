import { createServer, type Server } from 'node:http'
import {
	type AddressInfo,
	connect,
	createServer as createTcpServer,
} from 'node:net'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
	generateTestCertificate,
	type TestCertificate,
} from '../support/certificate.js'
import {
	type RunningEmulator,
	startTestEmulator,
} from '../support/emulator-fixture.js'

/** Sends raw bytes to a port and collects the answer until the socket closes. */
function exchange(port: number, bytes: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1', () => socket.write(bytes))
		let answer = ''

		socket.on('data', (chunk) => {
			answer += chunk.toString('utf8')
		})
		socket.on('close', () => resolve(answer))
		socket.on('error', reject)
	})
}

describe('the CONNECT proxy', () => {
	let certificate: TestCertificate
	let running: RunningEmulator
	let upstream: Server

	beforeAll(async () => {
		certificate = generateTestCertificate()
		running = await start({})
		upstream = createServer((request, response) => {
			response.setHeader('connection', 'close')
			response.end(`upstream answered ${request.url}`)
		})
		await new Promise<void>((resolve) =>
			upstream.listen(0, '127.0.0.1', resolve),
		)
	})

	afterEach(() => {
		running.logs.length = 0
	})

	afterAll(async () => {
		await running.stop()
		await new Promise((resolve) => upstream.close(resolve))
	})

	function start(environment: Record<string, string>) {
		return startTestEmulator({
			environment: {
				HTTPS_PORT: '0',
				PROXY_PORT: '0',
				TLS_CERTIFICATE_FILE: certificate.certificateFile,
				TLS_KEY_FILE: certificate.keyFile,
				...environment,
			},
			lambdaEndpoint: 'http://127.0.0.1:1',
		})
	}

	const proxyPort = (emulator = running) =>
		emulator.emulator.ports.proxy as number

	it('tunnels another host to where it points, the bytes sent along with the CONNECT included', async () => {
		const { port } = upstream.address() as AddressInfo
		const answer = await exchange(
			proxyPort(),
			`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\nGET /early HTTP/1.1\r\nHost: upstream\r\n\r\n`,
		)

		expect(answer).toMatch(/^HTTP\/1\.1 200 Connection Established\r\n\r\n/)
		expect(answer).toContain('upstream answered /early')
		expect(running.logs).toContainEqual({
			event: 'proxy_connect',
			host: '127.0.0.1',
			intercepted: false,
			port,
		})
	})

	it('answers 502 when nobody listens where the host points', async () => {
		const placeholder = createTcpServer()

		await new Promise<void>((resolve) =>
			placeholder.listen(0, '127.0.0.1', resolve),
		)

		const { port } = placeholder.address() as AddressInfo

		await new Promise((resolve) => placeholder.close(resolve))

		expect(
			await exchange(
				proxyPort(),
				`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: x\r\n\r\n`,
			),
		).toMatch(/^HTTP\/1\.1 502 Bad Gateway/)
		expect(running.logs).toContainEqual({
			event: 'proxy_denied',
			host: '127.0.0.1',
			port,
			reason: expect.stringMatching(/^upstream unreachable: /),
		})
	})

	it('refuses another host with 403 without passthrough, on port 443 unless it names one', async () => {
		const closed = await start({
			PROXY_PASSTHROUGH: 'false',
		})

		try {
			expect(
				await exchange(
					proxyPort(closed),
					'CONNECT example.com HTTP/1.1\r\nHost: example.com\r\n\r\n',
				),
			).toMatch(/^HTTP\/1\.1 403 Forbidden/)
			expect(closed.logs).toContainEqual(
				expect.objectContaining({
					event: 'proxy_denied',
					host: 'example.com',
					port: 443,
				}),
			)
		} finally {
			await closed.stop()
		}
	})

	it('answers 405 to a request that is no CONNECT', async () => {
		const response = await fetch(`http://127.0.0.1:${proxyPort()}/event`)

		expect(response.status).toBe(405)
		expect(await response.text()).toContain('only tunnels')
	})
})
