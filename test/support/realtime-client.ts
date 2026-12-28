// biome-ignore-all lint/suspicious/noExplicitAny: frames and authorizer events are free-form JSON in tests
import WebSocket from 'ws'

export type Frame = Record<string, any>

/** base64url JSON, as the clients write the `header-` subprotocol. */
export function headerProtocol(headers: Record<string, string>): string {
	return `header-${Buffer.from(JSON.stringify(headers)).toString('base64url')}`
}

/**
 * A `ws` client that queues what the server sends, so a test awaits the
 * next frame (of a type) in order.
 */
export class RealtimeTestClient {
	readonly frames: Frame[] = []
	private readonly _waiters: Array<{
		predicate: (frame: Frame) => boolean
		resolve: (frame: Frame) => void
	}> = []
	closeCode: number | undefined

	private constructor(readonly socket: WebSocket) {
		socket.on('message', (data) => {
			const frame = JSON.parse(data.toString()) as Frame
			const index = this._waiters.findIndex((waiter) => waiter.predicate(frame))

			if (index >= 0) {
				const [waiter] = this._waiters.splice(index, 1)

				waiter?.resolve(frame)

				return
			}

			this.frames.push(frame)
		})
		socket.on('close', (code) => {
			this.closeCode = code
		})
	}

	/** Opens a socket with the AppSync subprotocols for these headers. */
	static connect(
		url: string,
		headers: Record<string, string> | null,
		options: {
			protocols?: string[]
			ca?: string
		} = {},
	): Promise<RealtimeTestClient> {
		const protocols = options.protocols ?? [
			'aws-appsync-event-ws',
			...(headers
				? [
						headerProtocol(headers),
					]
				: []),
		]
		const socket = new WebSocket(url, protocols, {
			...(options.ca && {
				ca: options.ca,
			}),
		})

		return new Promise((resolve, reject) => {
			const client = new RealtimeTestClient(socket)

			socket.once('open', () => resolve(client))
			socket.once('unexpected-response', (_request, response) =>
				reject(
					Object.assign(new Error(`handshake ${response.statusCode}`), {
						statusCode: response.statusCode,
					}),
				),
			)
			socket.once('error', reject)
		})
	}

	send(frame: Frame): void {
		this.socket.send(JSON.stringify(frame))
	}

	/** The next frame matching (default: any), waiting up to `timeout` ms. */
	next(
		predicate: ((frame: Frame) => boolean) | string = () => true,
		timeout = 3_000,
	): Promise<Frame> {
		const test =
			typeof predicate === 'string'
				? (frame: Frame) => frame.type === predicate
				: predicate
		const index = this.frames.findIndex(test)

		if (index >= 0) {
			return Promise.resolve(this.frames.splice(index, 1)[0] as Frame)
		}

		return new Promise((resolve, reject) => {
			const waiter = {
				predicate: test,
				resolve: (frame: Frame) => {
					clearTimeout(timer)
					resolve(frame)
				},
			}
			const timer = setTimeout(() => {
				this._waiters.splice(this._waiters.indexOf(waiter), 1)
				reject(
					new Error(
						`no frame within ${timeout} ms; got ${JSON.stringify(this.frames)}`,
					),
				)
			}, timeout)

			this._waiters.push(waiter)
		})
	}

	/** Frames of a type that arrived and were not awaited. */
	unread(type?: string): Frame[] {
		return type
			? this.frames.filter((frame) => frame.type === type)
			: this.frames
	}

	/** `connection_init`, then the ack. */
	async initialize(): Promise<Frame> {
		this.send({
			type: 'connection_init',
		})

		return this.next('connection_ack')
	}

	/** Subscribes and returns the answer (`subscribe_success` or `subscribe_error`). */
	async subscribe(
		id: string,
		channel: string,
		authorization: Record<string, string>,
	): Promise<Frame> {
		this.send({
			authorization,
			channel,
			id,
			type: 'subscribe',
		})

		return this.next(
			(frame) =>
				frame.id === id &&
				(frame.type === 'subscribe_success' ||
					frame.type === 'subscribe_error'),
		)
	}

	closed(): Promise<number> {
		if (this.socket.readyState === WebSocket.CLOSED) {
			return Promise.resolve(this.closeCode ?? 0)
		}

		return new Promise((resolve) =>
			this.socket.once('close', (code) => resolve(code)),
		)
	}

	close(): void {
		this.socket.close()
	}
}

/** Waits `milliseconds`. */
export function sleep(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
