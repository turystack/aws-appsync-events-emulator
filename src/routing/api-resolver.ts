import type {
	ApiConfiguration,
	EmulatorConfiguration,
} from '../configuration/emulator-configuration.js'

function escapeRegularExpression(value: string): string {
	return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * A host template as a regular expression: `{apiId}` captures the API's id,
 * `{region}` is the configured region, `*` is one DNS label.
 */
export function hostTemplatePattern(template: string, region: string): RegExp {
	const source = template
		.split(/(\{apiId\}|\{region\}|\*)/)
		.map((part) => {
			switch (part) {
				case '{apiId}':
					return '(?<apiId>[A-Za-z0-9-]+)'
				case '{region}':
					return escapeRegularExpression(region)
				case '*':
					return '[A-Za-z0-9-]+'
				default:
					return escapeRegularExpression(part)
			}
		})
		.join('')

	return new RegExp(`^${source}$`, 'i')
}

/** A `Host` value without its port (`[::1]:443` → `::1`). */
export function hostnameOf(host: string | undefined): string {
	if (!host) {
		return ''
	}

	if (host.startsWith('[')) {
		return host.slice(1, host.indexOf(']'))
	}

	const colon = host.lastIndexOf(':')

	return colon >= 0 && host.indexOf(':') === colon ? host.slice(0, colon) : host
}

/**
 * Which API a request is for. `single`: the first API, whatever the host.
 * `host`: the API whose id a host template captures from the request's
 * host (or, on the WebSocket, from the `host` its authorization names).
 */
export class ApiResolver {
	private readonly _patterns: RegExp[]

	constructor(private readonly _configuration: EmulatorConfiguration) {
		this._patterns = _configuration.routing.hostTemplates.map((template) =>
			hostTemplatePattern(template, _configuration.region),
		)
	}

	/** The API for these hosts, the first that names one; `undefined` for none. */
	resolve(...hosts: Array<string | undefined>): ApiConfiguration | undefined {
		if (this._configuration.routing.mode === 'single') {
			return this._configuration.apis[0]
		}

		for (const host of hosts) {
			const apiId = this.apiIdOf(host)
			const api = this._configuration.apis.find(
				(candidate) => candidate.apiId === apiId,
			)

			if (api) {
				return api
			}
		}

		return undefined
	}

	/** The API id a host template captures from `host`. */
	apiIdOf(host: string | undefined): string | undefined {
		const hostname = hostnameOf(host)

		for (const pattern of this._patterns) {
			const match = pattern.exec(hostname)

			if (match) {
				return match.groups?.apiId
			}
		}

		return undefined
	}

	/** Whether `host` is one of the API hosts (what the proxy keeps). */
	isApiHost(host: string | undefined): boolean {
		const hostname = hostnameOf(host)

		return this._patterns.some((pattern) => pattern.test(hostname))
	}
}
