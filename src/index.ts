export {
	AuthorizationService,
	NOT_AUTHORIZED_MESSAGE,
} from './authorization/authorization-service.js'
export {
	LambdaAuthorizer,
	type LambdaAuthorizerEvent,
} from './authorization/lambda-authorizer.js'
export {
	LambdaInvoker,
	parseFunctionReference,
} from './authorization/lambda-invoker.js'
export {
	type Channel,
	channelMatches,
	MAXIMUM_CHANNEL_SEGMENTS,
	parseChannel,
} from './channel/channel.js'
export {
	type ApiConfiguration,
	type AuthorizationMode,
	type AuthorizationType,
	ConfigurationError,
	type ConfigurationFile,
	DEFAULT_HOST_TEMPLATES,
	type EmulatorConfiguration,
	loadConfiguration,
	validateConfiguration,
} from './configuration/emulator-configuration.js'
export { createLogger, type Logger, silentLogger } from './logging/logger.js'
export {
	MAXIMUM_EVENT_BYTES,
	MAXIMUM_EVENTS_PER_PUBLISH,
} from './publish/event-publisher.js'
export {
	decodeHeaderProtocol,
	EVENT_WEBSOCKET_PROTOCOL,
	REALTIME_PATH,
} from './realtime/realtime-gateway.js'
export { ApiResolver, hostTemplatePattern } from './routing/api-resolver.js'
export {
	AppSyncEventsEmulator,
	type EmulatorOptions,
	type EmulatorPorts,
	HEALTH_PATH,
} from './server/emulator.js'
export {
	parseAuthorizationHeader,
	signRequest,
	verifySignature,
} from './signature/signature-v4.js'
