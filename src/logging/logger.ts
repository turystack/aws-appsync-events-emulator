/** What a log line is about. */
export type LogEvent =
	| 'authorizer_invoked'
	| 'connect'
	| 'connect_denied'
	| 'disconnect'
	| 'emulator_started'
	| 'emulator_stopped'
	| 'protocol_error'
	| 'proxy_connect'
	| 'proxy_denied'
	| 'publish'
	| 'publish_denied'
	| 'request_rejected'
	| 'subscribe'
	| 'subscribe_denied'
	| 'unsubscribe'

export type LogFields = Record<string, unknown>

/** One JSON line per event. */
export type Logger = {
	log(event: LogEvent, fields?: LogFields): void
}

/**
 * Writes one JSON object per line — `time`, `level`, `event`, then the
 * fields — to stdout, or to `write` (a test's). Denials are `warn`.
 */
export function createLogger(
	write: (line: string) => void = (line) => {
		process.stdout.write(`${line}\n`)
	},
): Logger {
	return {
		log(event, fields = {}) {
			write(
				JSON.stringify({
					event,
					level:
						event.endsWith('_denied') ||
						event === 'protocol_error' ||
						event === 'request_rejected'
							? 'warn'
							: 'info',
					time: new Date().toISOString(),
					...fields,
				}),
			)
		},
	}
}

/** A logger that keeps nothing. */
export const silentLogger: Logger = {
	log() {},
}
