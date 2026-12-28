#!/usr/bin/env node
import {
	ConfigurationError,
	loadConfiguration,
} from './configuration/emulator-configuration.js'
import { AppSyncEventsEmulator } from './server/emulator.js'

/**
 * The container's entry point: the configuration from the environment
 * (and `CONFIG_FILE`), the emulator started, stopped on SIGTERM / SIGINT.
 */
async function main(): Promise<void> {
	let configuration: ReturnType<typeof loadConfiguration>

	try {
		configuration = loadConfiguration()
	} catch (error) {
		process.stderr.write(
			`${error instanceof ConfigurationError ? error.message : String(error)}\n`,
		)
		process.exit(1)
	}

	const emulator = new AppSyncEventsEmulator(configuration)

	await emulator.start()

	let stopping = false
	const stop = () => {
		if (stopping) {
			return
		}

		stopping = true
		void emulator.stop().finally(() => process.exit(0))
	}

	process.on('SIGTERM', stop)
	process.on('SIGINT', stop)
}

void main().catch((error: Error) => {
	process.stderr.write(
		`[aws-appsync-events-emulator] failed to start: ${error.message}\n`,
	)
	process.exit(1)
})
