import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SIGNALS = [
	'SIGTERM',
	'SIGINT',
] as const

/**
 * The entry point runs in this process, so its coverage counts: the exit is
 * recorded instead of made, and the signals go only to its own listeners.
 */
describe('the entry point', () => {
	const exit = vi.fn()
	const output: string[] = []
	const errors: string[] = []

	beforeEach(() => {
		vi.resetModules()
		exit.mockReset()
		output.length = 0
		errors.length = 0
		vi.spyOn(process, 'exit').mockImplementation(exit as never)
		vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
			output.push(String(text))

			return true
		})
		vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
			errors.push(String(text))

			return true
		})
		vi.stubEnv('CONFIG_FILE', undefined)
		vi.stubEnv('BIND_ADDRESS', '127.0.0.1')
		vi.stubEnv('HTTP_PORT', '0')
		vi.stubEnv('NAMESPACES', 'open')
		vi.stubEnv('LAMBDA_AUTHORIZER_FUNCTION', 'authorizer')
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
	})

	const logged = (event: string) =>
		output
			.filter((line) => line.startsWith('{'))
			.map((line) => JSON.parse(line))
			.filter((line) => line.event === event)

	it.each(SIGNALS)(
		'serves what the environment describes until %s, then exits 0',
		async (signal) => {
			const before = new Map(
				SIGNALS.map((name) => [
					name,
					process.listeners(name),
				]),
			)

			await import('../../src/main.js')
			await expect.poll(() => logged('emulator_started')).toHaveLength(1)

			const port = logged('emulator_started')[0].ports.http
			const health = await fetch(`http://127.0.0.1:${port}/health`)

			expect(await health.json()).toMatchObject({
				apis: [
					'local',
				],
				status: 'ok',
			})

			const added = (name: (typeof SIGNALS)[number]) =>
				process
					.listeners(name)
					.filter((listener) => !before.get(name)?.includes(listener))

			await expect.poll(() => added(signal)).toHaveLength(1)

			const listeners = SIGNALS.flatMap((name) =>
				added(name).map((listener) => ({
					listener,
					name,
				})),
			)
			const stop = added(signal)[0] as NodeJS.SignalsListener

			stop(signal)
			stop(signal)

			await expect
				.poll(() => exit.mock.calls)
				.toEqual([
					[
						0,
					],
				])
			expect(logged('emulator_stopped')).toHaveLength(1)
			await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow()

			for (const { listener, name } of listeners) {
				process.off(name, listener)
			}
		},
	)

	it('names every configuration problem and exits 1', async () => {
		vi.stubEnv('HTTP_PORT', 'abc')
		vi.stubEnv('API_ROUTING', 'nowhere')
		exit.mockImplementationOnce(() => {
			throw new Error('exited')
		})

		await import('../../src/main.js')
		await expect.poll(() => exit.mock.calls.length).toBeGreaterThan(0)

		expect(exit.mock.calls[0]).toEqual([
			1,
		])
		expect(errors[0]).toContain('invalid configuration')
		expect(errors[0]).toContain('HTTP_PORT must be a non-negative integer')
		expect(errors[0]).toContain('API_ROUTING must be single or host')
		expect(logged('emulator_started')).toEqual([])
	})

	it('exits 1 on a CONFIG_FILE that holds no object', async () => {
		const directory = mkdtempSync(path.join(tmpdir(), 'emulator-main-'))
		const file = path.join(directory, 'configuration.json')

		writeFileSync(file, 'null')
		vi.stubEnv('CONFIG_FILE', file)
		exit.mockImplementationOnce(() => {
			throw new Error('exited')
		})

		await import('../../src/main.js')
		await expect.poll(() => exit.mock.calls.length).toBeGreaterThan(0)
		rmSync(directory, {
			recursive: true,
		})

		expect(exit.mock.calls[0]).toEqual([
			1,
		])
		expect(errors[0]).toMatch(/\S/)
		expect(logged('emulator_started')).toEqual([])
	})

	it('says why it failed to start and exits 1', async () => {
		const holder = createServer()

		await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve))
		vi.stubEnv('HTTP_PORT', String((holder.address() as AddressInfo).port))

		await import('../../src/main.js')
		await expect
			.poll(() => exit.mock.calls)
			.toEqual([
				[
					1,
				],
			])
		await new Promise((resolve) => holder.close(resolve))

		expect(errors.join('')).toMatch(/failed to start: .*EADDRINUSE/)
	})
})
