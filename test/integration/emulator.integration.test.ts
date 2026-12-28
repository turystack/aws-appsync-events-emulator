import { type AddressInfo, connect, createServer } from 'node:net'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { loadConfiguration } from '../../src/configuration/emulator-configuration.js'
import { AppSyncEventsEmulator } from '../../src/server/emulator.js'
import {
	type RunningEmulator,
	startTestEmulator,
	testConfigurationFile,
} from '../support/emulator-fixture.js'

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

function configurationOn(port: number) {
	return loadConfiguration(
		{
			BIND_ADDRESS: '127.0.0.1',
			HTTP_PORT: String(port),
		},
		testConfigurationFile(),
	)
}

describe('AppSyncEventsEmulator', () => {
	let running: RunningEmulator

	beforeAll(async () => {
		running = await startTestEmulator({
			lambdaEndpoint: 'http://127.0.0.1:1',
		})
	})

	afterAll(() => running.stop())

	it('has no ports before it starts', () => {
		expect(() => new AppSyncEventsEmulator(configurationOn(0)).ports).toThrow(
			'[aws-appsync-events-emulator] not started',
		)
	})

	it('rejects the start when its port is taken, and still stops', async () => {
		const holder = createServer()

		await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve))

		const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
		const emulator = new AppSyncEventsEmulator(
			configurationOn((holder.address() as AddressInfo).port),
		)

		try {
			await expect(emulator.start()).rejects.toMatchObject({
				code: 'EADDRINUSE',
			})
			await emulator.stop()

			expect(write.mock.calls.map(([line]) => String(line))).toEqual([
				expect.stringContaining('"event":"emulator_stopped"'),
			])
		} finally {
			write.mockRestore()
			await new Promise((resolve) => holder.close(resolve))
		}
	})

	it('answers 500 InternalFailure, without the cause, to a target it cannot read', async () => {
		const answer = await exchange(
			running.emulator.ports.http,
			'GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		)

		expect(answer).toMatch(/^HTTP\/1\.1 500 /)
		expect(answer).toContain('InternalFailure')
		expect(answer).not.toContain('Invalid URL')
		expect(running.logs).toContainEqual({
			event: 'request_rejected',
			reason: 'Invalid URL',
			status: 500,
		})
	})

	it('drops an upgrade whose target it cannot read, and keeps serving', async () => {
		expect(
			await exchange(
				running.emulator.ports.http,
				'GET // HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
			),
		).toBe('')
		expect(running.logs).toContainEqual({
			event: 'connect_denied',
			reason: 'Invalid URL',
		})
		expect((await fetch(`${running.httpUrl}/health`)).status).toBe(200)
	})
})
