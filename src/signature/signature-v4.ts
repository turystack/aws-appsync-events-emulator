import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

import type {
	Credentials,
	SignatureVerificationMode,
} from '../configuration/emulator-configuration.js'

export const SIGNATURE_ALGORITHM = 'AWS4-HMAC-SHA256'

/** `YYYYMMDD'T'HHMMSS'Z'`, as `x-amz-date` carries it. */
const AMAZON_DATE_PATTERN = /^\d{8}T\d{6}Z$/

/** Headers by lower-case name, as Node's `IncomingMessage` gives them. */
export type HeaderMap = Record<string, string | string[] | undefined>

function sha256Hex(value: string | Buffer): string {
	return createHash('sha256').update(value).digest('hex')
}

function hmac(key: string | Buffer, value: string): Buffer {
	return createHmac('sha256', key).update(value, 'utf8').digest()
}

/** RFC 3986 encoding, as SigV4 wants it (`encodeURIComponent` plus `!'()*`). */
function escapeUri(value: string): string {
	return encodeURIComponent(value).replace(
		/[!'()*]/g,
		(character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
	)
}

/**
 * The canonical URI of a service other than S3: the path as sent, each
 * segment encoded once more (the AWS SDK's `uriEscapePath`), `.` and `..`
 * resolved.
 */
function canonicalPath(path: string): string {
	const segments: string[] = []

	for (const segment of path.split('/')) {
		if (segment === '' || segment === '.') {
			continue
		}

		if (segment === '..') {
			segments.pop()
		} else {
			segments.push(segment)
		}
	}

	const normalized = `${path.startsWith('/') ? '/' : ''}${segments.join('/')}${
		segments.length > 0 && path.endsWith('/') ? '/' : ''
	}`

	return escapeUri(normalized).replace(/%2F/g, '/')
}

function canonicalQuery(query: URLSearchParams): string {
	return [
		...query.entries(),
	]
		.filter(([key]) => key.toLowerCase() !== 'x-amz-signature')
		.map(([key, value]) => [
			escapeUri(key),
			escapeUri(value),
		])
		.sort(([leftKey, leftValue], [rightKey, rightValue]) =>
			leftKey === rightKey
				? (leftValue as string) < (rightValue as string)
					? -1
					: 1
				: (leftKey as string) < (rightKey as string)
					? -1
					: 1,
		)
		.map(([key, value]) => `${key}=${value}`)
		.join('&')
}

function headerValue(headers: HeaderMap, name: string): string | undefined {
	const value = headers[name]

	return Array.isArray(value) ? value.join(',') : value
}

/** Header names lower-cased: what the canonical request and lookups read. */
export function lowerCaseHeaders(
	headers: Record<string, string | string[] | undefined>,
): HeaderMap {
	return Object.fromEntries(
		Object.entries(headers).map(([name, value]) => [
			name.toLowerCase(),
			value,
		]),
	)
}

type CanonicalInput = {
	method: string
	path: string
	query: URLSearchParams
	headers: HeaderMap
	signedHeaders: string[]
	payloadHash: string
}

function canonicalRequest(input: CanonicalInput): string {
	const canonicalHeaders = input.signedHeaders
		.map(
			(name) =>
				`${name}:${(headerValue(input.headers, name) ?? '').trim().replace(/\s+/g, ' ')}\n`,
		)
		.join('')

	return [
		input.method.toUpperCase(),
		canonicalPath(input.path),
		canonicalQuery(input.query),
		canonicalHeaders,
		input.signedHeaders.join(';'),
		input.payloadHash,
	].join('\n')
}

function signingKey(
	secretAccessKey: string,
	date: string,
	region: string,
	service: string,
): Buffer {
	const dateKey = hmac(`AWS4${secretAccessKey}`, date)
	const regionKey = hmac(dateKey, region)
	const serviceKey = hmac(regionKey, service)

	return hmac(serviceKey, 'aws4_request')
}

function signature(input: {
	canonical: string
	amazonDate: string
	scope: string
	key: Buffer
}): string {
	const stringToSign = [
		SIGNATURE_ALGORITHM,
		input.amazonDate,
		input.scope,
		sha256Hex(input.canonical),
	].join('\n')

	return createHmac('sha256', input.key)
		.update(stringToSign, 'utf8')
		.digest('hex')
}

/** `20251220T101500Z` for a date. */
export function amazonDateOf(date: Date): string {
	return date
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d{3}/, '')
}

/**
 * Signs a request with SigV4 (the emulator's own calls: the Lambda Invoke
 * API). Returns the headers to send: the given ones plus `host`,
 * `x-amz-date`, `authorization` and, with a session, `x-amz-security-token`.
 */
export function signRequest(input: {
	method: string
	url: URL
	headers: Record<string, string>
	body: string
	credentials: Credentials
	region: string
	service: string
	date?: Date
}): Record<string, string> {
	const amazonDate = amazonDateOf(input.date ?? new Date())
	const date = amazonDate.slice(0, 8)
	const headers: Record<string, string> = {
		...Object.fromEntries(
			Object.entries(input.headers).map(([name, value]) => [
				name.toLowerCase(),
				value,
			]),
		),
		host: input.url.host,
		'x-amz-date': amazonDate,
		...(input.credentials.sessionToken && {
			'x-amz-security-token': input.credentials.sessionToken,
		}),
	}
	const signedHeaders = Object.keys(headers).sort()
	const scope = `${date}/${input.region}/${input.service}/aws4_request`
	const canonical = canonicalRequest({
		headers,
		method: input.method,
		path: input.url.pathname,
		payloadHash: sha256Hex(input.body),
		query: input.url.searchParams,
		signedHeaders,
	})
	const value = signature({
		amazonDate,
		canonical,
		key: signingKey(
			input.credentials.secretAccessKey,
			date,
			input.region,
			input.service,
		),
		scope,
	})

	return {
		...headers,
		authorization: `${SIGNATURE_ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders.join(';')}, Signature=${value}`,
	}
}

/** An `Authorization: AWS4-HMAC-SHA256 …` header read into its parts. */
export type ParsedAuthorization = {
	accessKeyId: string
	date: string
	region: string
	service: string
	signedHeaders: string[]
	signature: string
}

/** Whether an `Authorization` value is a SigV4 one (the IAM mode). */
export function isSignatureV4(value: string | undefined): boolean {
	return value?.trimStart().startsWith(`${SIGNATURE_ALGORITHM} `) ?? false
}

/** The parts of a SigV4 `Authorization` header; `null` when it is not one. */
export function parseAuthorizationHeader(
	value: string | undefined,
): ParsedAuthorization | null {
	if (!value || !isSignatureV4(value)) {
		return null
	}

	const parameters = new Map<string, string>()

	for (const part of value
		.trim()
		.slice(SIGNATURE_ALGORITHM.length)
		.split(',')) {
		const separator = part.indexOf('=')

		if (separator > 0) {
			parameters.set(
				part.slice(0, separator).trim(),
				part.slice(separator + 1).trim(),
			)
		}
	}

	const credential = parameters.get('Credential')?.split('/')
	const signedHeaders = parameters.get('SignedHeaders')
	const signatureValue = parameters.get('Signature')

	if (
		credential?.length !== 5 ||
		credential[4] !== 'aws4_request' ||
		!/^\d{8}$/.test(credential[1] ?? '') ||
		!signedHeaders ||
		!signatureValue ||
		!/^[0-9a-f]{64}$/.test(signatureValue)
	) {
		return null
	}

	return {
		accessKeyId: credential[0] as string,
		date: credential[1] as string,
		region: credential[2] as string,
		service: credential[3] as string,
		signature: signatureValue,
		signedHeaders: signedHeaders.split(';').map((name) => name.trim()),
	}
}

/** Why a signature was refused. */
export type SignatureRejection =
	/** No SigV4 `Authorization` at all. */
	| 'missing'
	/** Not the shape SigV4 has (bad header, no date, another service). */
	| 'malformed'
	/** `strict`: the access key is not among the configured ones. */
	| 'unknown_access_key'
	/** `strict`: the date is outside the allowed skew. */
	| 'expired'
	/** `strict`: the signature does not match. */
	| 'mismatch'

export type SignatureVerification =
	| {
			valid: true
			accessKeyId?: string
	  }
	| {
			valid: false
			rejection: SignatureRejection
			detail: string
	  }

function parseAmazonDate(value: string): Date {
	return new Date(
		`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`,
	)
}

/**
 * Checks a SigV4-signed request per `SIGV4_VERIFY`:
 *
 * - `off` — anything passes, even no signature.
 * - `shape` — an `Authorization` that parses as SigV4 for `service`, with
 *   `host` and `x-amz-date` signed and an `x-amz-date` of the right format
 *   and day; no cryptography.
 * - `strict` — `shape`, then the access key among `credentials`, the date
 *   within the skew, the scope's region, and the signature recomputed.
 */
export function verifySignature(input: {
	mode: SignatureVerificationMode
	method: string
	path: string
	query?: URLSearchParams
	headers: HeaderMap
	body: string | Buffer
	credentials: Credentials[]
	region: string
	service: string
	maximumClockSkewSeconds: number
	now?: Date
}): SignatureVerification {
	if (input.mode === 'off') {
		return {
			valid: true,
		}
	}

	const authorization = headerValue(input.headers, 'authorization')

	if (!isSignatureV4(authorization)) {
		return {
			detail: 'no SigV4 Authorization header',
			rejection: 'missing',
			valid: false,
		}
	}

	const parsed = parseAuthorizationHeader(authorization)

	if (!parsed) {
		return {
			detail:
				'Authorization is not Credential=…/<date>/<region>/<service>/aws4_request, SignedHeaders=…, Signature=<64 hex>',
			rejection: 'malformed',
			valid: false,
		}
	}

	if (parsed.service !== input.service) {
		return {
			detail: `signed for service ${parsed.service}, not ${input.service}`,
			rejection: 'malformed',
			valid: false,
		}
	}

	const amazonDate = headerValue(input.headers, 'x-amz-date')

	if (!amazonDate || !AMAZON_DATE_PATTERN.test(amazonDate)) {
		return {
			detail: 'x-amz-date is missing or not YYYYMMDDTHHMMSSZ',
			rejection: 'malformed',
			valid: false,
		}
	}

	if (amazonDate.slice(0, 8) !== parsed.date) {
		return {
			detail: 'the credential scope date is not the x-amz-date day',
			rejection: 'malformed',
			valid: false,
		}
	}

	for (const required of [
		'host',
		'x-amz-date',
	]) {
		if (!parsed.signedHeaders.includes(required)) {
			return {
				detail: `${required} is not among SignedHeaders`,
				rejection: 'malformed',
				valid: false,
			}
		}
	}

	if (input.mode === 'shape') {
		return {
			accessKeyId: parsed.accessKeyId,
			valid: true,
		}
	}

	const credentials = input.credentials.find(
		(candidate) => candidate.accessKeyId === parsed.accessKeyId,
	)

	if (!credentials) {
		return {
			detail: `access key ${parsed.accessKeyId} is not configured`,
			rejection: 'unknown_access_key',
			valid: false,
		}
	}

	const now = input.now ?? new Date()
	const skew = Math.abs(now.getTime() - parseAmazonDate(amazonDate).getTime())

	if (Number.isNaN(skew) || skew > input.maximumClockSkewSeconds * 1000) {
		return {
			detail: `x-amz-date ${amazonDate} is more than ${input.maximumClockSkewSeconds} s away`,
			rejection: 'expired',
			valid: false,
		}
	}

	if (parsed.region !== input.region) {
		return {
			detail: `signed for region ${parsed.region}, the API is in ${input.region}`,
			rejection: 'mismatch',
			valid: false,
		}
	}

	const payloadHash =
		headerValue(input.headers, 'x-amz-content-sha256') ?? sha256Hex(input.body)
	const canonical = canonicalRequest({
		headers: input.headers,
		method: input.method,
		path: input.path,
		payloadHash,
		query: input.query ?? new URLSearchParams(),
		signedHeaders: parsed.signedHeaders,
	})
	const expected = signature({
		amazonDate,
		canonical,
		key: signingKey(
			credentials.secretAccessKey,
			parsed.date,
			parsed.region,
			parsed.service,
		),
		scope: `${parsed.date}/${parsed.region}/${parsed.service}/aws4_request`,
	})
	const matches = timingSafeEqual(
		Buffer.from(expected, 'utf8'),
		Buffer.from(parsed.signature, 'utf8'),
	)

	if (!matches) {
		return {
			detail: 'the recomputed signature differs',
			rejection: 'mismatch',
			valid: false,
		}
	}

	if (
		headerValue(input.headers, 'x-amz-content-sha256') !== undefined &&
		headerValue(input.headers, 'x-amz-content-sha256') !==
			sha256Hex(input.body) &&
		headerValue(input.headers, 'x-amz-content-sha256') !== 'UNSIGNED-PAYLOAD'
	) {
		return {
			detail: 'x-amz-content-sha256 is not the hash of the body',
			rejection: 'mismatch',
			valid: false,
		}
	}

	return {
		accessKeyId: parsed.accessKeyId,
		valid: true,
	}
}
