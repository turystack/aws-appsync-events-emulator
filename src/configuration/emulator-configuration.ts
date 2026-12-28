import { readFileSync } from 'node:fs'

/** The authorization types the emulator implements (AppSync's `authType`). */
export const AUTHORIZATION_TYPES = [
	'API_KEY',
	'AWS_IAM',
	'AWS_LAMBDA',
] as const

export type AuthorizationType = (typeof AUTHORIZATION_TYPES)[number]

/** One entry of `connectionAuthModes`, `publishAuthModes`, … — AppSync's `AuthMode`. */
export type AuthorizationMode = {
	authType: AuthorizationType
}

/** AppSync's `LambdaAuthorizerConfig`. */
export type LambdaAuthorizerConfiguration = {
	/** The function's ARN (`arn:aws:lambda:<region>:<account>:function:<name>[:<qualifier>]`) or its name. */
	authorizerUri: string
	/** Seconds an answer is cached; AppSync's default is 0 (no cache), at most 3600. */
	authorizerResultTtlInSeconds?: number
	/** A token that does not match it is refused without calling the function. */
	identityValidationExpression?: string
}

/** AppSync's `AuthProvider`. */
export type AuthorizationProvider = {
	authType: AuthorizationType
	lambdaAuthorizerConfig?: LambdaAuthorizerConfiguration
}

/** AppSync's `EventConfig`. */
export type EventConfiguration = {
	authProviders: AuthorizationProvider[]
	connectionAuthModes: AuthorizationMode[]
	defaultPublishAuthModes: AuthorizationMode[]
	defaultSubscribeAuthModes: AuthorizationMode[]
}

/** AppSync's `ChannelNamespace`: unset modes fall back to the API's defaults. */
export type ChannelNamespaceConfiguration = {
	name: string
	publishAuthModes?: AuthorizationMode[]
	subscribeAuthModes?: AuthorizationMode[]
}

/** One Event API. */
export type ApiConfiguration = {
	apiId: string
	name?: string
	eventConfig: EventConfiguration
	channelNamespaces: ChannelNamespaceConfiguration[]
	/** The values `x-api-key` may carry when a mode is `API_KEY`. */
	apiKeys?: string[]
}

export type SignatureVerificationMode = 'off' | 'shape' | 'strict'

export type Credentials = {
	accessKeyId: string
	secretAccessKey: string
	sessionToken?: string
}

export type EmulatorConfiguration = {
	region: string
	accountId: string
	/** The interface every listener binds to. */
	bindAddress: string
	ports: {
		/** Plain HTTP and WebSocket (`ws://`). 0 picks a free port. */
		http: number
		/** HTTPS and secure WebSocket (`wss://`), with `tls`. */
		https?: number
		/** The forward proxy (`HTTPS_PROXY`), with `https`. */
		proxy?: number
	}
	tls?: {
		certificateFile: string
		keyFile: string
	}
	routing: {
		/** `single`: any host is the first API. `host`: the API named by the host. */
		mode: 'host' | 'single'
		/** Host names with `{apiId}`, `{region}` and `*` (one label). */
		hostTemplates: string[]
	}
	lambda: Credentials & {
		/** Where the Lambda Invoke API is: Floci, AWS (`https://lambda.<region>.amazonaws.com`), … */
		endpoint: string
		timeoutMilliseconds: number
	}
	signatureVerification: {
		mode: SignatureVerificationMode
		/** The key pairs `strict` accepts. */
		credentials: Credentials[]
		maximumClockSkewSeconds: number
	}
	realtime: {
		keepAliveIntervalMilliseconds: number
		connectionTimeoutMilliseconds: number
		maximumConnectionDurationMilliseconds: number
		/** `string`: `event` is the event's JSON text. `array`: `[<JSON text>]`, as the guide's example. */
		dataEventFormat: 'array' | 'string'
		/** `frame`: the socket opens, then `connection_error`. `http`: the upgrade is answered 401. */
		connectionDenial: 'frame' | 'http'
	}
	proxy: {
		/** Tunnel every host that is not an API's to where it points; false refuses them. */
		passthrough: boolean
	}
	apis: ApiConfiguration[]
}

export const DEFAULT_HOST_TEMPLATES = [
	'{apiId}.appsync-api.{region}.amazonaws.com',
	'{apiId}.appsync-realtime-api.{region}.amazonaws.com',
	'{apiId}.appsync-api.localhost',
	'{apiId}.appsync-realtime-api.localhost',
]

const SHARED_DEFAULTS: Omit<EmulatorConfiguration, 'apis'> = {
	accountId: '000000000000',
	bindAddress: '0.0.0.0',
	lambda: {
		accessKeyId: 'test',
		endpoint: 'http://localhost:4566',
		secretAccessKey: 'test',
		timeoutMilliseconds: 10_000,
	},
	ports: {
		http: 4580,
	},
	proxy: {
		passthrough: true,
	},
	realtime: {
		connectionDenial: 'frame',
		connectionTimeoutMilliseconds: 300_000,
		dataEventFormat: 'string',
		keepAliveIntervalMilliseconds: 60_000,
		maximumConnectionDurationMilliseconds: 24 * 60 * 60 * 1000,
	},
	region: 'us-east-1',
	routing: {
		hostTemplates: DEFAULT_HOST_TEMPLATES,
		mode: 'single',
	},
	signatureVerification: {
		credentials: [
			{
				accessKeyId: 'test',
				secretAccessKey: 'test',
			},
		],
		maximumClockSkewSeconds: 900,
		mode: 'shape',
	},
}

type Environment = Record<string, string | undefined>

/** A partial configuration as a JSON file holds it. */
export type ConfigurationFile = Partial<
	Omit<
		EmulatorConfiguration,
		| 'lambda'
		| 'ports'
		| 'proxy'
		| 'realtime'
		| 'routing'
		| 'signatureVerification'
	>
> & {
	lambda?: Partial<EmulatorConfiguration['lambda']>
	ports?: Partial<EmulatorConfiguration['ports']>
	proxy?: Partial<EmulatorConfiguration['proxy']>
	realtime?: Partial<EmulatorConfiguration['realtime']>
	routing?: Partial<EmulatorConfiguration['routing']>
	signatureVerification?: Partial<
		EmulatorConfiguration['signatureVerification']
	>
}

/** A configuration that names what is wrong with it, every problem at once. */
export class ConfigurationError extends Error {
	constructor(readonly problems: string[]) {
		super(
			`[aws-appsync-events-emulator] invalid configuration:\n- ${problems.join('\n- ')}`,
		)
		this.name = 'ConfigurationError'
	}
}

function list(value: string | undefined): string[] | undefined {
	if (value === undefined || value.trim() === '') {
		return undefined
	}

	return value
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item !== '')
}

function integer(
	name: string,
	value: string | undefined,
	problems: string[],
): number | undefined {
	if (value === undefined || value.trim() === '') {
		return undefined
	}

	const parsed = Number(value)

	if (!Number.isInteger(parsed) || parsed < 0) {
		problems.push(`${name} must be a non-negative integer, got "${value}"`)

		return undefined
	}

	return parsed
}

function modes(names: string[]): AuthorizationMode[] {
	return names.map((authType) => ({
		authType: authType as AuthorizationType,
	}))
}

function definedEntries<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(
		Object.entries(value).filter(([, entry]) => entry !== undefined),
	) as Partial<T>
}

/**
 * The single API the environment describes (`API_ID`, `NAMESPACES`, the
 * three `*_AUTH_MODES`, `LAMBDA_AUTHORIZER_*`, `API_KEYS`), with the defaults
 * of `@turystack/infra`: Lambda connects and subscribes, IAM publishes.
 */
function apiFromEnvironment(
	environment: Environment,
	problems: string[],
): ApiConfiguration | undefined {
	const namespaces = list(environment.NAMESPACES)

	if (!namespaces) {
		return undefined
	}

	const connection = list(environment.CONNECTION_AUTH_MODES) ?? [
		'AWS_LAMBDA',
	]
	const publish = list(environment.PUBLISH_AUTH_MODES) ?? [
		'AWS_IAM',
	]
	const subscribe = list(environment.SUBSCRIBE_AUTH_MODES) ?? [
		'AWS_LAMBDA',
	]
	const used = [
		...new Set([
			...connection,
			...publish,
			...subscribe,
		]),
	]
	const ttl = integer(
		'LAMBDA_AUTHORIZER_TTL_SECONDS',
		environment.LAMBDA_AUTHORIZER_TTL_SECONDS,
		problems,
	)
	const providers: AuthorizationProvider[] = used.map((authType) =>
		authType === 'AWS_LAMBDA'
			? {
					authType,
					lambdaAuthorizerConfig: {
						authorizerUri: environment.LAMBDA_AUTHORIZER_FUNCTION ?? '',
						...(ttl !== undefined && {
							authorizerResultTtlInSeconds: ttl,
						}),
						...(environment.LAMBDA_AUTHORIZER_VALIDATION_EXPRESSION && {
							identityValidationExpression:
								environment.LAMBDA_AUTHORIZER_VALIDATION_EXPRESSION,
						}),
					},
				}
			: {
					authType: authType as AuthorizationType,
				},
	)
	const apiKeys = list(environment.API_KEYS)

	return {
		apiId: environment.API_ID?.trim() || 'local',
		channelNamespaces: namespaces.map((name) => ({
			name,
		})),
		eventConfig: {
			authProviders: providers,
			connectionAuthModes: modes(connection),
			defaultPublishAuthModes: modes(publish),
			defaultSubscribeAuthModes: modes(subscribe),
		},
		...(apiKeys && {
			apiKeys,
		}),
	}
}

function credentialsList(
	value: string | undefined,
	problems: string[],
): Credentials[] | undefined {
	const entries = list(value)

	if (!entries) {
		return undefined
	}

	return entries.flatMap((entry) => {
		const separator = entry.indexOf(':')

		if (separator <= 0 || separator === entry.length - 1) {
			problems.push(
				'SIGV4_CREDENTIALS takes accessKeyId:secretAccessKey pairs, comma-separated',
			)

			return []
		}

		return [
			{
				accessKeyId: entry.slice(0, separator),
				secretAccessKey: entry.slice(separator + 1),
			},
		]
	})
}

/**
 * The configuration: the defaults, then the JSON file `CONFIG_FILE` names,
 * then the environment — the last one set wins. An API comes from the file
 * (`apis`) or, without one there, from the environment (`NAMESPACES`, …).
 *
 * @throws {ConfigurationError} with every problem found.
 */
export function loadConfiguration(
	environment: Environment = process.env,
	file?: ConfigurationFile,
): EmulatorConfiguration {
	const problems: string[] = []
	let fromFile: ConfigurationFile = file ?? {}

	if (!file && environment.CONFIG_FILE) {
		try {
			fromFile = JSON.parse(
				readFileSync(environment.CONFIG_FILE, 'utf8'),
			) as ConfigurationFile
		} catch (error) {
			throw new ConfigurationError([
				`CONFIG_FILE ${environment.CONFIG_FILE} could not be read as JSON: ${(error as Error).message}`,
			])
		}
	}

	const environmentApi = apiFromEnvironment(environment, problems)
	const certificateFile =
		environment.TLS_CERTIFICATE_FILE ?? fromFile.tls?.certificateFile
	const keyFile = environment.TLS_KEY_FILE ?? fromFile.tls?.keyFile
	const lambdaFunction = environment.LAMBDA_AUTHORIZER_FUNCTION
	const verification = environment.SIGV4_VERIFY?.trim()
	const routingMode = environment.API_ROUTING?.trim()
	const dataEventFormat = environment.DATA_EVENT_FORMAT?.trim()
	const connectionDenial = environment.CONNECTION_DENIAL?.trim()
	const passthrough = environment.PROXY_PASSTHROUGH?.trim()

	const configuration: EmulatorConfiguration = {
		accountId:
			environment.ACCOUNT_ID ?? fromFile.accountId ?? SHARED_DEFAULTS.accountId,
		// A copy: the environment's authorizer below must not change the caller's file.
		apis:
			(fromFile.apis && structuredClone(fromFile.apis)) ??
			(environmentApi
				? [
						environmentApi,
					]
				: []),
		bindAddress:
			environment.BIND_ADDRESS ??
			fromFile.bindAddress ??
			SHARED_DEFAULTS.bindAddress,
		lambda: {
			...SHARED_DEFAULTS.lambda,
			...fromFile.lambda,
			...definedEntries({
				accessKeyId: environment.LAMBDA_ACCESS_KEY_ID,
				endpoint: environment.LAMBDA_ENDPOINT,
				secretAccessKey: environment.LAMBDA_SECRET_ACCESS_KEY,
				sessionToken: environment.LAMBDA_SESSION_TOKEN,
				timeoutMilliseconds: integer(
					'LAMBDA_TIMEOUT_MILLISECONDS',
					environment.LAMBDA_TIMEOUT_MILLISECONDS,
					problems,
				),
			}),
		},
		ports: {
			...SHARED_DEFAULTS.ports,
			...fromFile.ports,
			...definedEntries({
				http: integer('HTTP_PORT', environment.HTTP_PORT, problems),
				https: integer('HTTPS_PORT', environment.HTTPS_PORT, problems),
				proxy: integer('PROXY_PORT', environment.PROXY_PORT, problems),
			}),
		},
		proxy: {
			...SHARED_DEFAULTS.proxy,
			...fromFile.proxy,
			...(passthrough !== undefined &&
				passthrough !== '' && {
					passthrough: passthrough === 'true',
				}),
		},
		realtime: {
			...SHARED_DEFAULTS.realtime,
			...fromFile.realtime,
			...(definedEntries({
				connectionDenial: connectionDenial || undefined,
				connectionTimeoutMilliseconds: integer(
					'CONNECTION_TIMEOUT_MILLISECONDS',
					environment.CONNECTION_TIMEOUT_MILLISECONDS,
					problems,
				),
				dataEventFormat: dataEventFormat || undefined,
				keepAliveIntervalMilliseconds: integer(
					'KEEP_ALIVE_INTERVAL_MILLISECONDS',
					environment.KEEP_ALIVE_INTERVAL_MILLISECONDS,
					problems,
				),
				maximumConnectionDurationMilliseconds: integer(
					'MAXIMUM_CONNECTION_DURATION_MILLISECONDS',
					environment.MAXIMUM_CONNECTION_DURATION_MILLISECONDS,
					problems,
				),
			}) as Partial<EmulatorConfiguration['realtime']>),
		},
		region: environment.REGION ?? fromFile.region ?? SHARED_DEFAULTS.region,
		routing: {
			...SHARED_DEFAULTS.routing,
			...fromFile.routing,
			...definedEntries({
				hostTemplates: list(environment.HOST_TEMPLATES),
				mode: routingMode || undefined,
			}),
		} as EmulatorConfiguration['routing'],
		signatureVerification: {
			...SHARED_DEFAULTS.signatureVerification,
			...fromFile.signatureVerification,
			...definedEntries({
				credentials: credentialsList(environment.SIGV4_CREDENTIALS, problems),
				mode: verification || undefined,
			}),
		} as EmulatorConfiguration['signatureVerification'],
		...(certificateFile &&
			keyFile && {
				tls: {
					certificateFile,
					keyFile,
				},
			}),
	}

	// A function named in the environment is the authorizer of the file's
	// APIs too: the e2e deploys it under a name of its stage.
	if (lambdaFunction && fromFile.apis) {
		for (const api of configuration.apis) {
			for (const provider of api.eventConfig.authProviders) {
				if (provider.authType === 'AWS_LAMBDA') {
					provider.lambdaAuthorizerConfig = {
						...provider.lambdaAuthorizerConfig,
						authorizerUri: lambdaFunction,
					}
				}
			}
		}
	}

	problems.push(...validateConfiguration(configuration))

	if (problems.length > 0) {
		throw new ConfigurationError(problems)
	}

	return configuration
}

const NAMESPACE_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/

/** Every problem of a configuration; none when it is usable. */
export function validateConfiguration(
	configuration: EmulatorConfiguration,
): string[] {
	const problems: string[] = []

	if (configuration.apis.length === 0) {
		problems.push(
			'no API: set NAMESPACES (and the authorizer) or give CONFIG_FILE with apis',
		)
	}

	if (
		configuration.routing.mode !== 'single' &&
		configuration.routing.mode !== 'host'
	) {
		problems.push('API_ROUTING must be single or host')
	}

	if (
		![
			'off',
			'shape',
			'strict',
		].includes(configuration.signatureVerification.mode)
	) {
		problems.push('SIGV4_VERIFY must be strict, shape or off')
	}

	if (
		configuration.signatureVerification.mode === 'strict' &&
		configuration.signatureVerification.credentials.length === 0
	) {
		problems.push('SIGV4_VERIFY=strict needs SIGV4_CREDENTIALS')
	}

	if (
		configuration.realtime.dataEventFormat !== 'string' &&
		configuration.realtime.dataEventFormat !== 'array'
	) {
		problems.push('DATA_EVENT_FORMAT must be string or array')
	}

	if (
		configuration.realtime.connectionDenial !== 'frame' &&
		configuration.realtime.connectionDenial !== 'http'
	) {
		problems.push('CONNECTION_DENIAL must be frame or http')
	}

	if (configuration.realtime.keepAliveIntervalMilliseconds <= 0) {
		problems.push('KEEP_ALIVE_INTERVAL_MILLISECONDS must be positive')
	}

	if (configuration.ports.https !== undefined && !configuration.tls) {
		problems.push('HTTPS_PORT needs TLS_CERTIFICATE_FILE and TLS_KEY_FILE')
	}

	if (
		configuration.ports.proxy !== undefined &&
		configuration.ports.https === undefined
	) {
		problems.push(
			'PROXY_PORT needs HTTPS_PORT: the proxy hands API hosts to it',
		)
	}

	const apiIds = new Set<string>()

	for (const api of configuration.apis) {
		const where = `api ${api.apiId}`

		if (!api.apiId || !/^[A-Za-z0-9-]+$/.test(api.apiId)) {
			problems.push(`${where}: apiId must be letters, digits and dashes`)
		}

		if (apiIds.has(api.apiId)) {
			problems.push(`${where}: apiId is declared twice`)
		}

		apiIds.add(api.apiId)

		if (!api.channelNamespaces || api.channelNamespaces.length === 0) {
			problems.push(`${where}: no channel namespace`)
		}

		const providers = new Map(
			(api.eventConfig?.authProviders ?? []).map((provider) => [
				provider.authType,
				provider,
			]),
		)

		for (const provider of providers.values()) {
			if (!AUTHORIZATION_TYPES.includes(provider.authType)) {
				problems.push(
					`${where}: authType ${provider.authType} is not emulated (API_KEY, AWS_IAM, AWS_LAMBDA)`,
				)
			}

			if (provider.authType === 'AWS_LAMBDA') {
				const lambda = provider.lambdaAuthorizerConfig

				if (!lambda?.authorizerUri) {
					problems.push(
						`${where}: AWS_LAMBDA needs the authorizer function (LAMBDA_AUTHORIZER_FUNCTION or lambdaAuthorizerConfig.authorizerUri)`,
					)
				}

				const ttl = lambda?.authorizerResultTtlInSeconds

				if (
					ttl !== undefined &&
					(!Number.isInteger(ttl) || ttl < 0 || ttl > 3600)
				) {
					problems.push(
						`${where}: authorizerResultTtlInSeconds must be 0 to 3600`,
					)
				}

				if (lambda?.identityValidationExpression) {
					try {
						new RegExp(lambda.identityValidationExpression)
					} catch {
						problems.push(
							`${where}: identityValidationExpression is no regular expression`,
						)
					}
				}
			}
		}

		const checkModes = (
			label: string,
			list: AuthorizationMode[] | undefined,
			required: boolean,
		) => {
			if (!list || list.length === 0) {
				if (required) {
					problems.push(`${where}: ${label} is empty`)
				}

				return
			}

			for (const mode of list) {
				if (!providers.has(mode.authType)) {
					problems.push(
						`${where}: ${label} names ${mode.authType}, which is not among authProviders`,
					)
				}
			}
		}

		checkModes(
			'connectionAuthModes',
			api.eventConfig?.connectionAuthModes,
			true,
		)
		checkModes(
			'defaultPublishAuthModes',
			api.eventConfig?.defaultPublishAuthModes,
			true,
		)
		checkModes(
			'defaultSubscribeAuthModes',
			api.eventConfig?.defaultSubscribeAuthModes,
			true,
		)

		const names = new Set<string>()

		for (const namespace of api.channelNamespaces ?? []) {
			if (!NAMESPACE_PATTERN.test(namespace.name)) {
				problems.push(
					`${where}: namespace "${namespace.name}" must be 1 to 50 letters, digits and dashes, no dash at either end`,
				)
			}

			if (names.has(namespace.name)) {
				problems.push(
					`${where}: namespace "${namespace.name}" is declared twice`,
				)
			}

			names.add(namespace.name)
			checkModes(
				`namespace ${namespace.name} publishAuthModes`,
				namespace.publishAuthModes,
				false,
			)
			checkModes(
				`namespace ${namespace.name} subscribeAuthModes`,
				namespace.subscribeAuthModes,
				false,
			)
		}
	}

	return problems
}
