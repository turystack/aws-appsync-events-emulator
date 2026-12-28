// biome-ignore-all lint/suspicious/noExplicitAny: frames and authorizer events are free-form JSON in tests
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/** What the fake answers for one invocation. */
export type FakeLambdaAnswer =
	| {
			payload: unknown
	  }
	| {
			functionError: string
			payload: unknown
	  }
	| {
			status: number
			payload: unknown
	  }
	| {
			delayMilliseconds: number
			payload: unknown
	  }

export type FakeLambdaHandler = (
	event: any,
) => FakeLambdaAnswer | Promise<FakeLambdaAnswer>

export type FakeLambdaCall = {
	method: string
	path: string
	query: URLSearchParams
	headers: IncomingHttpHeaders
	body: string
	event: any
}

export type FakeLambda = {
	endpoint: string
	calls: FakeLambdaCall[]
	setHandler(handler: FakeLambdaHandler): void
	close(): Promise<void>
}

/**
 * A stand-in for the Lambda Invoke API
 * (`POST /2015-03-31/functions/{name}/invocations`): records each call and
 * answers what the handler returns.
 */
export async function startFakeLambda(
	initial: FakeLambdaHandler,
): Promise<FakeLambda> {
	let handler = initial
	const calls: FakeLambdaCall[] = []
	const server: Server = createServer((request, response) => {
		const chunks: Buffer[] = []

		request.on('data', (chunk: Buffer) => chunks.push(chunk))
		request.on('end', async () => {
			const body = Buffer.concat(chunks).toString('utf8')
			const url = new URL(request.url ?? '/', 'http://localhost')
			const event = body ? JSON.parse(body) : null

			calls.push({
				body,
				event,
				headers: request.headers,
				method: request.method ?? '',
				path: url.pathname,
				query: url.searchParams,
			})

			const answer = await handler(event)

			if ('delayMilliseconds' in answer) {
				await new Promise((resolve) =>
					setTimeout(resolve, answer.delayMilliseconds),
				)
			}

			const status = 'status' in answer ? answer.status : 200

			response.writeHead(status, {
				'content-type': 'application/json',
				...('functionError' in answer && {
					'x-amz-function-error': answer.functionError,
				}),
			})
			response.end(JSON.stringify(answer.payload))
		})
	})

	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

	const { port } = server.address() as AddressInfo

	return {
		calls,
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve())
				server.closeAllConnections()
			}),
		endpoint: `http://127.0.0.1:${port}`,
		setHandler(next) {
			handler = next
		},
	}
}
