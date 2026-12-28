import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'

const JSON_CONTENT_TYPE = 'application/json; charset=UTF-8'

/** A JSON answer, with the request id AWS sends. */
export function sendJson(
	response: ServerResponse,
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): void {
	const text = JSON.stringify(body)

	response.writeHead(status, {
		'content-length': Buffer.byteLength(text),
		'content-type': JSON_CONTENT_TYPE,
		'x-amzn-requestid': randomUUID(),
		...headers,
	})
	response.end(text)
}

/**
 * AppSync's error envelope: `{ errors: [{ errorType, message? }] }`, with
 * `x-amzn-ErrorType`. `messageFirst` writes `message` before `errorType`, as
 * AWS does for `SerializationException`.
 */
export function sendError(
	response: ServerResponse,
	status: number,
	errorType: string,
	message?: string,
	options: {
		messageFirst?: boolean
	} = {},
): void {
	// Built from ordered pairs: JSON keeps insertion order, and AWS's order
	// differs between error types.
	const pairs: Array<
		[
			string,
			string,
		]
	> =
		message === undefined
			? [
					[
						'errorType',
						errorType,
					],
				]
			: options.messageFirst
				? [
						[
							'message',
							message,
						],
						[
							'errorType',
							errorType,
						],
					]
				: [
						[
							'errorType',
							errorType,
						],
						[
							'message',
							message,
						],
					]
	const entry = Object.fromEntries(pairs)

	sendJson(
		response,
		status,
		{
			errors: [
				entry,
			],
		},
		{
			'x-amzn-errortype': errorType,
		},
	)
}
