import { readFileSync } from 'node:fs'
import {
	createServer as createHttpServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

import { AuthorizationService } from '../authorization/authorization-service.js'
import { LambdaAuthorizer } from '../authorization/lambda-authorizer.js'
import { LambdaInvoker } from '../authorization/lambda-invoker.js'
import type { EmulatorConfiguration } from '../configuration/emulator-configuration.js'
import { handlePublish } from '../http/publish-handler.js'
import { sendError, sendJson } from '../http/responses.js'
import { createLogger, type Logger } from '../logging/logger.js'
import { createConnectProxy } from '../proxy/connect-proxy.js'
import { RealtimeGateway } from '../realtime/realtime-gateway.js'
import { SubscriptionRegistry } from '../realtime/subscription-registry.js'
import { ApiResolver } from '../routing/api-resolver.js'

/** The health route, outside AppSync's paths. */
export const HEALTH_PATH = '/health'

/** The ports the emulator listens on, once started. */
export type EmulatorPorts = {
	http: number
	https?: number
	proxy?: number
}

export type EmulatorOptions = {
	logger?: Logger
	/** The fetch the Lambda Invoke calls use — a test's. */
	fetch?: typeof fetch
}

function listen(server: Server, port: number, host: string): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(port, host, () => {
			server.off('error', reject)
			resolve((server.address() as AddressInfo).port)
		})
	})
}

function close(server: Server | undefined): Promise<void> {
	if (!server?.listening) {
		return Promise.resolve()
	}

	return new Promise((resolve) => {
		server.close(() => resolve())
		server.closeAllConnections?.()
	})
}

/**
 * The AppSync Events emulator: `POST /event` and `/event/realtime` on HTTP
 * and, with TLS, HTTPS; the forward proxy with `ports.proxy`; `GET /health`.
 */
export class AppSyncEventsEmulator {
	readonly registry = new SubscriptionRegistry()
	readonly logger: Logger
	readonly resolver: ApiResolver
	readonly lambdaAuthorizer: LambdaAuthorizer
	private readonly _authorizationService: AuthorizationService
	private readonly _gateway: RealtimeGateway
	private readonly _servers: Server[] = []
	private _ports: EmulatorPorts | undefined

	constructor(
		readonly configuration: EmulatorConfiguration,
		options: EmulatorOptions = {},
	) {
		this.logger = options.logger ?? createLogger()
		this.resolver = new ApiResolver(configuration)
		this.lambdaAuthorizer = new LambdaAuthorizer(
			new LambdaInvoker(
				configuration.lambda,
				configuration.region,
				options.fetch,
			),
			configuration.accountId,
			this.logger,
		)
		this._authorizationService = new AuthorizationService(
			configuration,
			this.lambdaAuthorizer,
		)
		this._gateway = new RealtimeGateway({
			authorizationService: this._authorizationService,
			configuration,
			logger: this.logger,
			registry: this.registry,
			resolver: this.resolver,
		})
	}

	/** The ports, once `start` resolved. */
	get ports(): EmulatorPorts {
		if (!this._ports) {
			throw new Error('[aws-appsync-events-emulator] not started')
		}

		return this._ports
	}

	async start(): Promise<EmulatorPorts> {
		const { bindAddress, ports, tls } = this.configuration
		const httpServer = this._attach(createHttpServer())

		this._servers.push(httpServer)

		const started: EmulatorPorts = {
			http: await listen(httpServer, ports.http, bindAddress),
		}

		if (ports.https !== undefined && tls) {
			const httpsServer = this._attach(
				createHttpsServer({
					cert: readFileSync(tls.certificateFile),
					key: readFileSync(tls.keyFile),
				}),
			)

			this._servers.push(httpsServer)
			started.https = await listen(httpsServer, ports.https, bindAddress)
		}

		if (ports.proxy !== undefined && started.https !== undefined) {
			const proxy = createConnectProxy({
				httpsPort: started.https,
				logger: this.logger,
				passthrough: this.configuration.proxy.passthrough,
				resolver: this.resolver,
			})

			this._servers.push(proxy)
			started.proxy = await listen(proxy, ports.proxy, bindAddress)
		}

		this._ports = started
		this.logger.log('emulator_started', {
			apis: this.configuration.apis.map((api) => ({
				apiId: api.apiId,
				namespaces: api.channelNamespaces.map((namespace) => namespace.name),
			})),
			lambdaEndpoint: this.configuration.lambda.endpoint,
			ports: started,
			region: this.configuration.region,
			routing: this.configuration.routing.mode,
			signatureVerification: this.configuration.signatureVerification.mode,
		})

		return started
	}

	async stop(): Promise<void> {
		await this._gateway.close()
		await Promise.all(this._servers.map((server) => close(server)))
		this._servers.length = 0
		this.lambdaAuthorizer.clear()
		this.logger.log('emulator_stopped')
	}

	private _attach<T extends Server>(server: T): T {
		server.on(
			'request',
			(request: IncomingMessage, response: ServerResponse) => {
				this._handleRequest(request, response).catch((error: unknown) => {
					this.logger.log('request_rejected', {
						reason: error instanceof Error ? error.message : String(error),
						status: 500,
					})

					if (!response.headersSent) {
						sendError(response, 500, 'InternalFailure', 'Internal error')
					} else {
						response.destroy()
					}
				})
			},
		)
		server.on(
			'upgrade',
			(request: IncomingMessage, socket: Duplex, head: Buffer) => {
				this._gateway
					.handleUpgrade(request, socket, head)
					.catch((error: unknown) => {
						this.logger.log('connect_denied', {
							reason: error instanceof Error ? error.message : String(error),
						})
						socket.destroy()
					})
			},
		)

		return server
	}

	private async _handleRequest(
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> {
		const path = new URL(request.url ?? '/', 'http://localhost').pathname

		if (request.method === 'GET' && path === HEALTH_PATH) {
			sendJson(response, 200, {
				apis: this.configuration.apis.map((api) => api.apiId),
				status: 'ok',
				subscriptions: this.registry.count(),
			})

			return
		}

		const api = this.resolver.resolve(request.headers.host)

		if (!api) {
			this.logger.log('request_rejected', {
				host: request.headers.host ?? null,
				method: request.method,
				path,
				reason: 'no API for this host',
				status: 404,
			})
			request.resume()
			sendError(
				response,
				404,
				'ResourceNotFoundException',
				'Unable to find the Api.',
			)

			return
		}

		if (request.method === 'POST' && path === '/event') {
			await handlePublish(request, response, api, {
				authorizationService: this._authorizationService,
				logger: this.logger,
				registry: this.registry,
			})

			return
		}

		this.logger.log('request_rejected', {
			apiId: api.apiId,
			method: request.method,
			path,
			reason: 'unknown operation',
			status: 404,
		})
		request.resume()
		sendError(
			response,
			404,
			'UnknownOperationException',
			'Unknown Operation Request.',
		)
	}
}
