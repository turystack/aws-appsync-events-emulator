import path from 'node:path'

import { defineConfig } from 'vitest/config'

export default defineConfig({
	cacheDir: path.resolve(import.meta.dirname, 'node_modules/.vite'),
	resolve: {
		alias: [
			// The interoperability test imports @turystack/nestjs-notifications'
			// realtime sources from the sibling folder; they import each other
			// through their own `@/` alias.
			{
				find: /^@\/realtime\//,
				replacement: `${path.resolve(import.meta.dirname, '../nestjs-notifications/src/realtime')}/`,
			},
		],
	},
	test: {
		coverage: {
			exclude: [
				'**/*.test.*',
				'**/index.ts',
			],
			include: [
				'src/**/*.ts',
			],
			reportsDirectory: 'coverage',
			thresholds: {
				branches: 85,
				functions: 85,
				lines: 85,
				perFile: true,
				statements: 85,
			},
		},
		include: [
			'test/**/*.test.ts',
		],
		testTimeout: 20_000,
	},
})
