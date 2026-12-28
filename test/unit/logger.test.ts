import { afterEach, describe, expect, it, vi } from 'vitest'

import { createLogger, type LogEvent } from '../../src/logging/logger.js'

describe('createLogger', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('writes one JSON object with the event, the time and the fields', () => {
		const lines: string[] = []

		createLogger((line) => lines.push(line)).log('publish', {
			channel: '/open/a',
			events: 2,
		})

		expect(lines).toHaveLength(1)

		const line = JSON.parse(lines[0] as string)

		expect(line).toMatchObject({
			channel: '/open/a',
			event: 'publish',
			events: 2,
			level: 'info',
		})
		expect(new Date(line.time).toISOString()).toBe(line.time)
	})

	it.each<
		[
			LogEvent,
			string,
		]
	>([
		[
			'connect_denied',
			'warn',
		],
		[
			'publish_denied',
			'warn',
		],
		[
			'protocol_error',
			'warn',
		],
		[
			'request_rejected',
			'warn',
		],
		[
			'connect',
			'info',
		],
		[
			'emulator_stopped',
			'info',
		],
	])('logs %s as %s', (event, level) => {
		const lines: string[] = []

		createLogger((line) => lines.push(line)).log(event)

		expect(JSON.parse(lines[0] as string).level).toBe(level)
	})

	it('writes to stdout, one line per event, without a writer', () => {
		const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)

		createLogger().log('emulator_stopped')

		const written = String(write.mock.calls[0]?.[0])

		expect(write).toHaveBeenCalledTimes(1)
		expect(written.endsWith('\n')).toBe(true)
		expect(JSON.parse(written)).toMatchObject({
			event: 'emulator_stopped',
		})
	})
})
