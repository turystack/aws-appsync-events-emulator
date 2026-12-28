import type { EmulatorConfiguration } from '../configuration/emulator-configuration.js'
import { signRequest } from '../signature/signature-v4.js'

/** A function named by an ARN or a name, as `authorizerUri` holds it. */
export type FunctionReference = {
	functionName: string
	qualifier?: string
	/** The ARN's region, when it is one. */
	region?: string
}

const FUNCTION_ARN =
	/^arn:aws[a-zA-Z-]*:lambda:([a-z0-9-]+):\d{12}:function:([A-Za-z0-9-_]+)(?::([A-Za-z0-9-_$]+))?$/

/** `arn:aws:lambda:us-east-1:000000000000:function:name:live` → its name, qualifier and region. */
export function parseFunctionReference(value: string): FunctionReference {
	const match = FUNCTION_ARN.exec(value.trim())

	if (!match) {
		return {
			functionName: value.trim(),
		}
	}

	return {
		functionName: match[2] as string,
		region: match[1] as string,
		...(match[3] && {
			qualifier: match[3],
		}),
	}
}

/** What the Invoke API answered. */
export type InvocationResult =
	| {
			outcome: 'returned'
			/** The function's return value, parsed. */
			payload: unknown
			status: number
	  }
	| {
			outcome: 'failed'
			/** `function_error`, `http_<status>`, `timeout`, `unreachable`, `bad_payload`. */
			reason: string
			status: number | null
			detail?: string
	  }

/**
 * Calls a function through the standard Lambda Invoke API —
 * `POST {endpoint}/2015-03-31/functions/{name}/invocations`, request/response,
 * signed with SigV4 for `lambda` — so the same call reaches Floci, AWS, or
 * any endpoint that speaks it.
 */
export class LambdaInvoker {
	constructor(
		private readonly _configuration: EmulatorConfiguration['lambda'],
		private readonly _defaultRegion: string,
		private readonly _fetch: typeof fetch = globalThis.fetch,
	) {}

	async invoke(
		reference: FunctionReference,
		event: unknown,
	): Promise<InvocationResult> {
		const base = this._configuration.endpoint.replace(/\/+$/, '')
		const url = new URL(
			`${base}/2015-03-31/functions/${encodeURIComponent(reference.functionName)}/invocations`,
		)

		if (reference.qualifier) {
			url.searchParams.set('Qualifier', reference.qualifier)
		}

		const body = JSON.stringify(event)
		const headers = signRequest({
			body,
			credentials: this._configuration,
			headers: {
				'content-type': 'application/json',
				'x-amz-invocation-type': 'RequestResponse',
			},
			method: 'POST',
			region: reference.region ?? this._defaultRegion,
			service: 'lambda',
			url,
		})
		// fetch sets Host itself, to the value that was signed.
		const { host: _host, ...sent } = headers
		let response: Response

		try {
			response = await this._fetch(url, {
				body,
				headers: sent,
				method: 'POST',
				signal: AbortSignal.timeout(this._configuration.timeoutMilliseconds),
			})
		} catch (error) {
			const timedOut =
				error instanceof Error &&
				(error.name === 'TimeoutError' || error.name === 'AbortError')

			return {
				detail: error instanceof Error ? error.message : String(error),
				outcome: 'failed',
				reason: timedOut ? 'timeout' : 'unreachable',
				status: null,
			}
		}

		const text = await response.text()

		if (!response.ok) {
			return {
				detail: text.slice(0, 500),
				outcome: 'failed',
				reason: `http_${response.status}`,
				status: response.status,
			}
		}

		const functionError = response.headers.get('x-amz-function-error')

		if (functionError) {
			return {
				detail: `${functionError}: ${text.slice(0, 500)}`,
				outcome: 'failed',
				reason: 'function_error',
				status: response.status,
			}
		}

		try {
			return {
				outcome: 'returned',
				payload: text === '' ? null : JSON.parse(text),
				status: response.status,
			}
		} catch {
			return {
				detail: text.slice(0, 500),
				outcome: 'failed',
				reason: 'bad_payload',
				status: response.status,
			}
		}
	}
}
