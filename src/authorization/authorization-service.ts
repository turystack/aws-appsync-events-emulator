import type {
	AuthorizationOperation,
	LambdaAuthorizer,
} from './lambda-authorizer.js'

import type { Channel } from '../channel/channel.js'
import type {
	ApiConfiguration,
	AuthorizationMode,
	AuthorizationType,
	EmulatorConfiguration,
} from '../configuration/emulator-configuration.js'
import {
	isSignatureV4,
	lowerCaseHeaders,
	verifySignature,
} from '../signature/signature-v4.js'

/** AppSync's text for a refused credential. */
export const NOT_AUTHORIZED_MESSAGE =
	'You are not authorized to make this call.'

/** AWS's text for a SigV4 signature that does not match. */
export const SIGNATURE_MISMATCH_MESSAGE =
	'The request signature we calculated does not match the signature you provided. Check your AWS Secret Access Key and signing method. Consult the service documentation for details.'

export type AuthorizationDecision =
	| {
			authorized: true
			mode: AuthorizationType
			handlerContext?: Record<string, string>
			cached?: boolean
	  }
	| {
			authorized: false
			mode?: AuthorizationType
			/** The HTTP status of an HTTP publish. */
			status: number
			errorType: string
			/**
			 * The message AppSync gives; absent where it gives none (no
			 * credential at all, an unknown namespace).
			 */
			message?: string
			/** Why, for the log. */
			reason: string
	  }

/** The request a SigV4 signature covers. */
export type SignedRequest = {
	method: string
	path: string
	query?: URLSearchParams
	body: string | Buffer
}

function header(
	headers: Record<string, string | string[] | undefined>,
	name: string,
): string | undefined {
	const value = headers[name]

	return Array.isArray(value) ? value.join(',') : value
}

function flatHeaders(
	headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(headers)
			.filter(([, value]) => value !== undefined)
			.map(([name, value]) => [
				name,
				Array.isArray(value) ? value.join(',') : (value as string),
			]),
	)
}

/** The modes an operation of a namespace takes: its own, else the API's defaults. */
export function modesOf(
	api: ApiConfiguration,
	operation: AuthorizationOperation,
	namespaceName?: string,
): AuthorizationMode[] {
	if (operation === 'EVENT_CONNECT') {
		return api.eventConfig.connectionAuthModes
	}

	const namespace = api.channelNamespaces.find(
		(candidate) => candidate.name === namespaceName,
	)

	if (operation === 'EVENT_PUBLISH') {
		return namespace?.publishAuthModes?.length
			? namespace.publishAuthModes
			: api.eventConfig.defaultPublishAuthModes
	}

	return namespace?.subscribeAuthModes?.length
		? namespace.subscribeAuthModes
		: api.eventConfig.defaultSubscribeAuthModes
}

/**
 * Picks the mode a request's credentials name among those allowed, then
 * checks them:
 *
 * - `x-api-key` → `API_KEY`: one of the API's keys.
 * - `Authorization: AWS4-HMAC-SHA256 …` → `AWS_IAM`: SigV4 per `SIGV4_VERIFY`.
 * - any other `Authorization` → `AWS_LAMBDA`: the authorizer decides.
 *
 * A request naming no allowed mode is refused without a message, as AppSync
 * does; with `SIGV4_VERIFY=off` an IAM mode lets even an unsigned one through.
 */
export class AuthorizationService {
	constructor(
		private readonly _configuration: EmulatorConfiguration,
		private readonly _lambdaAuthorizer: LambdaAuthorizer,
	) {}

	async authorize(input: {
		api: ApiConfiguration
		operation: AuthorizationOperation
		headers: Record<string, string | string[] | undefined>
		channel?: Channel
		signedRequest: SignedRequest
	}): Promise<AuthorizationDecision> {
		const modes = modesOf(input.api, input.operation, input.channel?.namespace)
		const allowed = new Set(modes.map((mode) => mode.authType))
		const lower = lowerCaseHeaders(input.headers)
		const apiKey = header(lower, 'x-api-key')
		const authorization = header(lower, 'authorization')
		const verification = this._configuration.signatureVerification

		if (apiKey !== undefined && allowed.has('API_KEY')) {
			if ((input.api.apiKeys ?? []).includes(apiKey)) {
				return {
					authorized: true,
					mode: 'API_KEY',
				}
			}

			return {
				authorized: false,
				errorType: 'UnauthorizedException',
				message: NOT_AUTHORIZED_MESSAGE,
				mode: 'API_KEY',
				reason: 'api_key_unknown',
				status: 401,
			}
		}

		const lambdaApplies =
			authorization !== undefined && allowed.has('AWS_LAMBDA')

		if (
			allowed.has('AWS_IAM') &&
			(isSignatureV4(authorization) ||
				(verification.mode === 'off' && !lambdaApplies))
		) {
			const result = verifySignature({
				body: input.signedRequest.body,
				credentials: verification.credentials,
				headers: lower,
				maximumClockSkewSeconds: verification.maximumClockSkewSeconds,
				method: input.signedRequest.method,
				mode: verification.mode,
				path: input.signedRequest.path,
				query: input.signedRequest.query,
				region: this._configuration.region,
				service: 'appsync',
			})

			if (result.valid) {
				return {
					authorized: true,
					mode: 'AWS_IAM',
				}
			}

			switch (result.rejection) {
				case 'mismatch':
					return {
						authorized: false,
						errorType: 'BadRequestException',
						message: SIGNATURE_MISMATCH_MESSAGE,
						mode: 'AWS_IAM',
						reason: `sigv4_${result.rejection}: ${result.detail}`,
						status: 400,
					}
				case 'unknown_access_key':
					return {
						authorized: false,
						errorType: 'UnrecognizedClientException',
						message: 'The security token included in the request is invalid.',
						mode: 'AWS_IAM',
						reason: `sigv4_${result.rejection}: ${result.detail}`,
						status: 403,
					}
				case 'expired':
					return {
						authorized: false,
						errorType: 'InvalidSignatureException',
						message: `Signature expired: ${result.detail}`,
						mode: 'AWS_IAM',
						reason: `sigv4_${result.rejection}: ${result.detail}`,
						status: 403,
					}
				default:
					return {
						authorized: false,
						errorType: 'IncompleteSignatureException',
						message: result.detail,
						mode: 'AWS_IAM',
						reason: `sigv4_${result.rejection}: ${result.detail}`,
						status: 403,
					}
			}
		}

		if (authorization !== undefined && allowed.has('AWS_LAMBDA')) {
			const provider = input.api.eventConfig.authProviders.find(
				(candidate) => candidate.authType === 'AWS_LAMBDA',
			)
			const decision = await this._lambdaAuthorizer.authorize({
				api: input.api,
				channel: input.channel,
				configuration: provider?.lambdaAuthorizerConfig ?? {
					authorizerUri: '',
				},
				operation: input.operation,
				requestHeaders: flatHeaders(input.headers),
				token: authorization,
			})

			if (decision.authorized) {
				return {
					authorized: true,
					cached: decision.cached,
					mode: 'AWS_LAMBDA',
					...(decision.handlerContext && {
						handlerContext: decision.handlerContext,
					}),
				}
			}

			return {
				authorized: false,
				errorType: 'UnauthorizedException',
				message: NOT_AUTHORIZED_MESSAGE,
				mode: 'AWS_LAMBDA',
				reason: decision.cached
					? `${decision.reason} (cached)`
					: decision.reason,
				status: 401,
			}
		}

		return {
			authorized: false,
			errorType: 'UnauthorizedException',
			reason: `no credential for the allowed modes (${[
				...allowed,
			].join(', ')})`,
			status: 401,
		}
	}
}
