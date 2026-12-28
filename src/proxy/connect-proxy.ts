import { createServer, type IncomingMessage, type Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'

import type { Logger } from '../logging/logger.js'
import type { ApiResolver } from '../routing/api-resolver.js'

export type ConnectProxyOptions = {
	resolver: ApiResolver
	/** Where the emulator's HTTPS listener is. */
	httpsPort: number
	/** Tunnel other hosts to where they point; false refuses them. */
	passthrough: boolean
	logger: Logger
}

function splitTarget(target: string): {
	hostname: string
	port: number
} {
	const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(target)

	if (!match) {
		return {
			hostname: target,
			port: 443,
		}
	}

	return {
		hostname: match[1] as string,
		port: Number(match[2]),
	}
}

/**
 * A forward proxy for `HTTPS_PROXY` (Node's `NODE_USE_ENV_PROXY=1`): a
 * `CONNECT` to an API host (`<id>.appsync-api.<region>.amazonaws.com`, the
 * host templates) is tunnelled to the emulator's own HTTPS listener, whose
 * certificate names those hosts; any other host is tunnelled to where it
 * points (or refused without `passthrough`). So a process publishes to the
 * AWS-shaped endpoint unchanged and reaches the emulator.
 */
export function createConnectProxy(options: ConnectProxyOptions): Server {
	const server = createServer((_request, response) => {
		response.writeHead(405, {
			'content-type': 'text/plain',
		})
		response.end('This proxy only tunnels: CONNECT host:port\n')
	})

	server.on(
		'connect',
		(request: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
			const { hostname, port } = splitTarget(request.url ?? '')
			const intercepted = options.resolver.isApiHost(hostname)

			clientSocket.on('error', () => {
				clientSocket.destroy()
			})

			if (!intercepted && !options.passthrough) {
				options.logger.log('proxy_denied', {
					host: hostname,
					port,
					reason: 'not an API host and PROXY_PASSTHROUGH=false',
				})
				clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')

				return
			}

			const upstream: Socket = intercepted
				? connect(options.httpsPort, '127.0.0.1')
				: connect(port, hostname)

			upstream.on('connect', () => {
				options.logger.log('proxy_connect', {
					host: hostname,
					intercepted,
					port,
				})
				clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')

				if (head.length > 0) {
					upstream.write(head)
				}

				upstream.pipe(clientSocket)
				clientSocket.pipe(upstream)
			})
			upstream.on('error', (error) => {
				options.logger.log('proxy_denied', {
					host: hostname,
					port,
					reason: `upstream unreachable: ${error.message}`,
				})
				clientSocket.end(
					'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n',
				)
			})
			clientSocket.on('close', () => upstream.destroy())
			upstream.on('close', () => clientSocket.destroy())
		},
	)

	return server
}
