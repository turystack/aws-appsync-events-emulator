<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/aws-appsync-events-emulator</h1>
  <p>A local emulator of AWS AppSync Events that runs in Docker.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/aws-appsync-events-emulator"><img src="https://img.shields.io/npm/v/@turystack/aws-appsync-events-emulator" alt="npm version" /></a>
    <a href="https://github.com/turystack/aws-appsync-events-emulator/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/aws-appsync-events-emulator/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/aws-appsync-events-emulator/actions/workflows/tests.yml"><img src="https://github.com/turystack/aws-appsync-events-emulator/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/aws-appsync-events-emulator/actions/workflows/build.yml"><img src="https://github.com/turystack/aws-appsync-events-emulator/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/aws-appsync-events-emulator/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/aws-appsync-events-emulator/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/aws-appsync-events-emulator">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/aws-appsync-events-emulator">npm</a> ·
    <a href="https://github.com/turystack/aws-appsync-events-emulator/issues">Issues</a>
  </p>
</div>

## What it solves

- **HTTP publish** (`POST /event`) with the IAM signature checked by its shape or in full.
- **The realtime WebSocket** (`/event/realtime`), with connect, subscribe, publish and keep-alive.
- **Authorization per namespace**, with Lambda authorizers called through the Lambda Invoke API.
- **The same wire contract as AWS:** an app changes its endpoints, not its code.

## Installation

```bash
pnpm add -D @turystack/aws-appsync-events-emulator
```

It installs the `aws-appsync-events-emulator` command. The `Dockerfile` that the quick start builds is in this repository.

## Quick start

```sh
docker build -t aws-appsync-events-emulator:0.1.0 .

docker run --rm -p 4580:4580 \
  -e NAMESPACES=user,chat \
  -e LAMBDA_ENDPOINT=http://host.docker.internal:4566 \
  -e LAMBDA_AUTHORIZER_FUNCTION=arn:aws:lambda:us-east-1:000000000000:function:my-authorizer \
  aws-appsync-events-emulator:0.1.0

curl -s localhost:4580/health   # {"apis":["local"],"status":"ok","subscriptions":0}
```

Without Docker: `pnpm install --registry=https://registry.npmjs.org/ && pnpm build && NAMESPACES=user,chat … node dist/main.js`.

## Overview

A local emulator of **AWS AppSync Events** APIs, built to run in Docker next to
[Floci](https://floci.io). It covers:

- the HTTP publish (`POST /event`, IAM SigV4);
- the realtime WebSocket (`/event/realtime`);
- per-namespace authorization, where `AWS_LAMBDA` invokes the authorizer through the standard
  Lambda Invoke API, so Floci, AWS and any Invoke-compatible endpoint all work.

It speaks AppSync's wire contract, so application code changes nothing. The
`@turystack/nestjs-notifications` publisher and authorizer and the `MoldaRealtime` / `molda-realtime`
native clients work against it with only environment variables changed.

- [Quick start](#quick-start)
- [Next to Floci (docker compose)](#next-to-floci-docker-compose)
- [Pointing the apps at it](#pointing-the-apps-at-it)
  - [Optional: HTTPS and the `CONNECT` proxy](#optional-https-and-the-connect-proxy)
- [The authorizer Lambda in Floci](#the-authorizer-lambda-in-floci)
- [Configuration](#configuration)
- [What it implements](#what-it-implements)
- [Confirmed and inferred protocol facts](#confirmed-and-inferred-protocol-facts)
- [Differences from AWS](#differences-from-aws)
- [Logs](#logs)
- [Development](#development)

## Next to Floci (docker compose)

The snippet goes under `services:` beside `floci` (here in the shape of `acme/docker-compose.yml`). It uses one
port, 4580, which serves plain HTTP (the publish) and `ws://` (the WebSocket). That is all the default setup needs;
the HTTPS listener and the proxy are an [optional extra](#optional-https-and-the-connect-proxy).

```yaml
  # The local AppSync Events: the realtime API the API and workers publish
  # to (IAM) and the apps subscribe to (the realtime authorizer, a Lambda in
  # Floci).
  appsync-events:
    build: ../turystack/aws-appsync-events-emulator   # or image: aws-appsync-events-emulator:0.1.0
    restart: unless-stopped
    ports:
      - '127.0.0.1:${APPSYNC_EVENTS_PORT:-38924}:4580'
    environment:
      API_ID: local
      REGION: us-east-1
      NAMESPACES: user,chat
      # IAM publishes; the authorizer connects and subscribes (the defaults, as @turystack/infra creates the API).
      LAMBDA_ENDPOINT: http://floci:4566
      LAMBDA_AUTHORIZER_FUNCTION: arn:aws:lambda:us-east-1:000000000000:function:e2e-acme-realtime-authorizer-fn
      SIGV4_VERIFY: shape
    depends_on:
      floci:
        condition: service_healthy
    # The image has its own HEALTHCHECK (GET /health); repeated here for compose's `depends_on`.
    healthcheck:
      test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:4580/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval: 5s
      timeout: 3s
      retries: 12
```

Notes on the snippet:

- **Ports.** 38924 continues the project's 38920+ block (38923 is the Floci console); the optional HTTPS listener and
  proxy take 38925 and 38926. Bind them to `127.0.0.1` only.
- **Persistence.** None. Subscriptions live as long as their sockets, as on AWS.

## Pointing the apps at it

### API and workers (the publisher)

`AppSyncRealtimePublisher` takes any `http://` or `https://` endpoint ending in `/event`, like an AWS SDK `endpoint`
override, and signs it with SigV4 as on AWS. Only the region cannot be read from a host that is not AWS's, so
`REALTIME_EVENTS_REGION` names it. The app's `.env` needs the three realtime variables and the local credentials:

| Variable | Value |
|---|---|
| `REALTIME_EVENTS_ENDPOINT` | `http://<emulator>:4580/event`: `http://127.0.0.1:38924/event` from the host with the snippet above, `http://appsync-events:4580/event` from another service of the compose file |
| `REALTIME_EVENTS_REGION` | `us-east-1`, the emulator's `REGION` (`strict` SigV4 refuses a publish signed for another region) |
| `REALTIME_EVENTS_NAMESPACES` | `user,chat` |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | `test` / `test`, as the e2e already sets for Floci |

No proxy, no certificate, no host-name tricks. Without `REALTIME_EVENTS_REGION` the publisher refuses the boot,
because `127.0.0.1` names no region.

### Native apps and e2e subscribers (the WebSocket)

| Variable | Value |
|---|---|
| `REALTIME_EVENTS_WEBSOCKET_ENDPOINT` | `ws://<emulator>:4580/event/realtime`: `ws://127.0.0.1:38924/event/realtime` from the host with the snippet above |
| `host` (in `RealtimeConfiguration`) | the HTTP endpoint's host, as on AWS (`127.0.0.1:38924`); any value is accepted in single-API mode |

In single-API mode (the default) the `host` the client sends is accepted whatever it is. The simulators reach the
host's loopback directly. An Android emulator uses `10.0.2.2` instead of `127.0.0.1`. Cleartext `ws://` needs the
platform's local-network exception (ATS `NSAllowsLocalNetworking`, or Android's network security config). `RealtimeConfiguration.fromHttpEndpoint`
derives the AWS realtime host, so locally pass `url` and `host` explicitly instead.

### Optional: HTTPS and the `CONNECT` proxy

Only for a client that insists on an AWS-shaped `https://` host (an older publisher, or a native client that derives
the realtime host from it). The emulator then also serves HTTPS and `wss://` (`HTTPS_PORT`) and a forward proxy
(`PROXY_PORT`). Add to the snippet:

```yaml
    ports:
      - '127.0.0.1:${APPSYNC_EVENTS_HTTPS_PORT:-38925}:4581'
      - '127.0.0.1:${APPSYNC_EVENTS_PROXY_PORT:-38926}:4582'
    environment:
      HTTPS_PORT: '4581'
      PROXY_PORT: '4582'
    # Its certificate is written here on first start.
    volumes:
      - ./.appsync-events:/certificates
```

The `./.appsync-events` directory must be writable by uid 1000, the image's `node` user. On Docker Desktop for macOS
any directory works. On Linux, create it first with `mkdir -m 777`. Add it to `.gitignore`.

The endpoint keeps its AWS shape and the process is routed to the emulator through Node's built-in proxy support.
Node's docs list `NODE_USE_ENV_PROXY` from v24.0.0 (`fetch`), with the `http`/`https` agents from v24.5.0. It was
verified publishing through the proxy on Node 24.11.1 (`node:24.11.1-alpine3.22`) and on Node 22.22.0, the host's,
where an automated test also covers it.

| Variable | Value |
|---|---|
| `REALTIME_EVENTS_ENDPOINT` | `https://local.appsync-api.us-east-1.amazonaws.com/event` (`local` = `API_ID`, `us-east-1` = `REGION`; the region is read from the host) |
| `REALTIME_EVENTS_NAMESPACES` | `user,chat` |
| `NODE_USE_ENV_PROXY` | `1` |
| `HTTPS_PROXY` | `http://127.0.0.1:38926` (the emulator's proxy port) |
| `NO_PROXY` | `localhost,127.0.0.1` (Floci, Postgres and the other local services stay direct) |
| `NODE_EXTRA_CA_CERTS` | `<repo>/.appsync-events/certificate.pem` |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | `test` / `test` |

How the proxy routes each `CONNECT`:

- **API hosts.** A host that matches a host template (`*.appsync-api.<region>.amazonaws.com`, …) is tunnelled to the
  emulator's own HTTPS listener. Its certificate names those hosts, so the TLS check passes with
  `NODE_EXTRA_CA_CERTS`.
- **Every other host.** The tunnel goes to where the host points (the Stripe test API, for example), unless
  `PROXY_PASSTHROUGH=false`.

Plain `http://` calls are not proxied, because `HTTP_PROXY` is not set.

Alternative without the proxy: point the endpoint's host at the emulator yourself. Add
`127.0.0.1 local.appsync-api.us-east-1.amazonaws.com` to `/etc/hosts` and set
`REALTIME_EVENTS_ENDPOINT=https://local.appsync-api.us-east-1.amazonaws.com:38925/event`. You still need
`NODE_EXTRA_CA_CERTS`.

A WebSocket client can likewise use `wss://localhost:38925/event/realtime` with the certificate trusted, and
`host` = `local.appsync-api.us-east-1.amazonaws.com`.

## The authorizer Lambda in Floci

The emulator calls the authorizer as AppSync does. The call is
`POST {LAMBDA_ENDPOINT}/2015-03-31/functions/{name}/invocations`, signed with SigV4 for `lambda` using
`LAMBDA_ACCESS_KEY_ID`/`LAMBDA_SECRET_ACCESS_KEY` (`test`/`test` by default, as Floci takes). The function is the
workers' bundle of `createRealtimeAuthorizer(…)`, the same one `@turystack/infra` deploys as
`<stage>-<project>-realtime-authorizer-fn`.

`nestjs-events local` creates the event handlers in Floci, but not the realtime authorizer. So create it once per Floci
volume, with Floci's own CLI or the host's pointed at Floci:

```sh
# The workers' realtime authorizer bundle (realtime.authorizer.bundle in the infra declaration), zipped.
cd apps/workers/dist && zip -r /tmp/realtime-authorizer.zip .

env -u AWS_PROFILE AWS_ENDPOINT_URL=http://127.0.0.1:38921 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
  AWS_REGION=us-east-1 AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null \
  aws lambda create-function \
    --function-name e2e-acme-realtime-authorizer-fn \
    --runtime nodejs24.x \
    --handler <bundle file without extension>.handler \
    --role arn:aws:iam::000000000000:role/realtime-authorizer \
    --zip-file fileb:///tmp/realtime-authorizer.zip \
    --environment 'Variables={DATABASE_URL=…,…}'   # the keys realtime.authorizer.environment declares
```

Then set `LAMBDA_AUTHORIZER_FUNCTION` to its ARN (or just its name). Floci runs the function as a sibling container on
the compose network, so it reaches Postgres as `postgres:5432`. A later code change is
`aws lambda update-function-code --function-name … --zip-file …`.

Any other Invoke-compatible endpoint works the same way. On real AWS, set
`LAMBDA_ENDPOINT=https://lambda.<region>.amazonaws.com` with real credentials.

## Configuration

The settings are read in this order, later ones winning:

1. the defaults;
2. the JSON file `CONFIG_FILE` names;
3. the environment variables.

The API comes from the file's `apis`, or, without them, from the environment (`NAMESPACES` and the rest). An invalid
configuration stops the start and lists every problem.

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `CONFIG_FILE` | none | A JSON file of the shape below. |
| `HTTP_PORT` | `4580` | HTTP and `ws://`. `0` picks a free port. |
| `HTTPS_PORT` | none | HTTPS and `wss://`. In the image, a certificate is generated into `TLS_DIRECTORY` (default `/certificates`) on first start unless `TLS_CERTIFICATE_FILE` is set. |
| `PROXY_PORT` | none | The `CONNECT` proxy, for `HTTPS_PROXY`. Needs `HTTPS_PORT`. |
| `PROXY_PASSTHROUGH` | `true` | Tunnel non-API hosts to where they point. `false` refuses them (403). |
| `TLS_CERTIFICATE_FILE` / `TLS_KEY_FILE` | none | PEM files for `HTTPS_PORT`. |
| `TLS_HOSTNAMES` | none | Extra names for the generated certificate, comma-separated. |
| `BIND_ADDRESS` | `0.0.0.0` | Where every listener binds. |
| `REGION` | `us-east-1` | The API's region. It is checked against the SigV4 scope in `strict` and filled into `{region}`. |
| `ACCOUNT_ID` | `000000000000` | `requestContext.accountId` of the authorizer event. |
| `API_ID` | `local` | The API's id (env-defined API). |
| `NAMESPACES` | none | Its channel namespaces, comma-separated. This defines the env API. |
| `CONNECTION_AUTH_MODES` | `AWS_LAMBDA` | Comma-separated `API_KEY`, `AWS_IAM`, `AWS_LAMBDA`. |
| `PUBLISH_AUTH_MODES` | `AWS_IAM` | Default publish modes of every namespace. |
| `SUBSCRIBE_AUTH_MODES` | `AWS_LAMBDA` | Default subscribe modes of every namespace. |
| `API_KEYS` | none | Values `x-api-key` may carry, comma-separated. |
| `LAMBDA_AUTHORIZER_FUNCTION` | none | The authorizer's ARN (`…:function:name[:qualifier]`) or name. It also overrides the file's `authorizerUri`. |
| `LAMBDA_AUTHORIZER_TTL_SECONDS` | `0` (AWS default) | `authorizerResultTtlInSeconds`, 0 to 3600. |
| `LAMBDA_AUTHORIZER_VALIDATION_EXPRESSION` | none | `identityValidationExpression`. A token that does not match is refused without invoking. |
| `LAMBDA_ENDPOINT` | `http://localhost:4566` | The Lambda Invoke API's base URL (`http://floci:4566` in compose). |
| `LAMBDA_ACCESS_KEY_ID` / `LAMBDA_SECRET_ACCESS_KEY` / `LAMBDA_SESSION_TOKEN` | `test` / `test` / none | What the Invoke call is signed with. |
| `LAMBDA_TIMEOUT_MILLISECONDS` | `10000` | AWS's standard authorizer timeout. A timeout refuses. |
| `SIGV4_VERIFY` | `shape` | `strict`: full SigV4 check against `SIGV4_CREDENTIALS`, the region and a 15-minute skew. `shape`: the `Authorization` header must parse as SigV4 for `appsync`, sign `host` and `x-amz-date`, and carry a well-formed `x-amz-date`; no crypto. `off`: IAM modes take anything, even unsigned. |
| `SIGV4_CREDENTIALS` | `test:test` | `accessKeyId:secretAccessKey` pairs that `strict` accepts, comma-separated. |
| `API_ROUTING` | `single` | `single`: any host is the first API. `host`: the API is named by the host (see `HOST_TEMPLATES`). |
| `HOST_TEMPLATES` | `{apiId}.appsync-api.{region}.amazonaws.com`, `{apiId}.appsync-realtime-api.{region}.amazonaws.com`, `{apiId}.appsync-api.localhost`, `{apiId}.appsync-realtime-api.localhost` | Comma-separated. `{apiId}` captures the id, `{region}` is `REGION`, `*` is one label. They also decide what the proxy intercepts. |
| `KEEP_ALIVE_INTERVAL_MILLISECONDS` | `60000` | How often `ka` is sent. |
| `CONNECTION_TIMEOUT_MILLISECONDS` | `300000` | `connectionTimeoutMs` of `connection_ack`. |
| `MAXIMUM_CONNECTION_DURATION_MILLISECONDS` | `86400000` | A socket is closed after this (24 h, as on AWS). |
| `DATA_EVENT_FORMAT` | `string` | `string`: `"event": "<JSON text>"`. `array`: `"event": ["<JSON text>"]`. See the protocol notes below. |
| `CONNECTION_DENIAL` | `frame` | `frame`: a refused connect opens, answers `connection_error` and closes (1008). `http`: the handshake gets 401. |

### Configuration file

The file mirrors AppSync's own `CreateApi` / `CreateChannelNamespace` shapes (`EventConfig`, `AuthProvider`,
`AuthMode`, `LambdaAuthorizerConfig`), so an infra declaration maps onto it one to one:

```json
{
  "region": "us-east-1",
  "accountId": "000000000000",
  "routing": { "mode": "host" },
  "lambda": { "endpoint": "http://floci:4566" },
  "apis": [
    {
      "apiId": "local",
      "apiKeys": ["da2-local"],
      "eventConfig": {
        "authProviders": [
          { "authType": "AWS_IAM" },
          {
            "authType": "AWS_LAMBDA",
            "lambdaAuthorizerConfig": {
              "authorizerUri": "arn:aws:lambda:us-east-1:000000000000:function:e2e-acme-realtime-authorizer-fn",
              "authorizerResultTtlInSeconds": 0
            }
          },
          { "authType": "API_KEY" }
        ],
        "connectionAuthModes": [{ "authType": "AWS_LAMBDA" }],
        "defaultPublishAuthModes": [{ "authType": "AWS_IAM" }],
        "defaultSubscribeAuthModes": [{ "authType": "AWS_LAMBDA" }]
      },
      "channelNamespaces": [
        { "name": "user" },
        { "name": "chat" },
        { "name": "public", "subscribeAuthModes": [{ "authType": "API_KEY" }] }
      ]
    }
  ]
}
```

There is no control plane (`CreateApi`, `GetApi`, …). The configuration is declarative, read once at start. That was
enough for the e2e and avoided a second surface to keep faithful.

## What it implements

**HTTP publish, `POST /event`.** The body is `{ "channel": "/ns/a/b", "events": ["<JSON text>", …] }`.

- **Limits.** 1 to 5 events per publish. The channel has 1 to 5 segments, with an optional leading and trailing slash.
  A segment is 1 to 50 letters, digits and dashes, starting and ending with a letter or digit. Wildcards are refused.
- **Namespace.** The namespace (first segment) must be declared.
- **Authorization.** The credentials must name one of the namespace's publish modes:
  - `x-api-key` → `API_KEY`;
  - `Authorization: AWS4-HMAC-SHA256 …` → `AWS_IAM`;
  - any other `Authorization` → `AWS_LAMBDA` (`EVENT_PUBLISH`).
- **Success.** `200 {"failed":[],"successful":[{"identifier":"<uuid>","index":0}]}`. An event that is not valid JSON
  or is over 240 KB is listed under `failed` (`code`, `errorMessage`); the others are broadcast.
- **Errors.** AppSync's envelope `{"errors":[{"errorType", "message"?}]}` with `x-amzn-ErrorType`:

| Case | Answer |
|---|---|
| No credential for the allowed modes, or unknown namespace | 401 `UnauthorizedException`, no message |
| Wrong API key, or the Lambda refused | 401 `UnauthorizedException` "You are not authorized to make this call." |
| Invalid channel (wildcard, space, 6 segments, …) | 400 `BadRequestException` "Invalid Channel Format" |
| 6+ events | 400 `BadRequestException` "Input exceeded 5 event limit" |
| `channel` / `events` missing | 400 `BadRequestException` "Missing channel" / "Missing events" |
| Body not JSON / `events` not a list / an event not a string | 400 `SerializationException` (message written first): "Unable to parse request body" / "Expected list or null" / "Start of structure or map found where not expected." |
| `strict`: signature mismatch | 400 `BadRequestException` "The request signature we calculated does not match…" |
| `strict`: unknown key / date out of skew; malformed SigV4 | 403 `UnrecognizedClientException` / `InvalidSignatureException`; 403 `IncompleteSignatureException` |
| Other path or method | 404 `UnknownOperationException` "Unknown Operation Request." |
| `API_ROUTING=host`, host names no API | 404 `ResourceNotFoundException` "Unable to find the Api." |

**WebSocket, `/event/realtime`.**

- **Handshake.**
  - The client must offer `aws-appsync-event-ws`, which the server selects; otherwise the handshake gets 400.
  - `header-<base64url(JSON)>` carries the authorization headers, which go through `EVENT_CONNECT` with the
    connection modes. A `header-` value that does not decode gets 400.
  - In `host` routing, the API is read from the socket's `Host`, then from the `host` field of the authorization.
- **Frames.**
  - `connection_init` (optional) → `{"type":"connection_ack","connectionTimeoutMs":300000}`. `{"type":"ka"}` follows
    every interval. It starts at the ack, or at the first subscribe or publish when there was no init.
  - `subscribe {id, channel, authorization}` → `subscribe_success {id}` or `subscribe_error {id, errors:[{errorType, message}]}`.
    - The id must match `^[a-zA-Z0-9-_+]{1,128}$` and be unique on the connection.
    - The channel may end in `*`, which matches every channel below at any depth (`/chat/*` hears `/chat/a` and
      `/chat/a/b`, not `/chat`).
    - The authorization goes through `EVENT_SUBSCRIBE` with the namespace's subscribe modes.
  - `unsubscribe {id}` → `unsubscribe_success {id}`, or `unsubscribe_error` with `UnknownOperationError`
    "Unknown operation id <id>".
  - `publish {id, channel, events, authorization}` → `publish_success {id, successful, failed}` or
    `publish_error {id, errors}`. It goes through the namespace's publish modes, so where only IAM publishes, a client
    with a Lambda token is refused (`UnauthorizedException`).
  - Each published event reaches every matching subscription of every connection as its own `{"type":"data","id":<subscription id>,"event":"<JSON text>"}`, in order. The publisher's own subscriptions are included.
  - Messages of one connection are handled in the order they arrive. A message type the emulator does not know gets
    `{"type":"error","errors":[{"errorType":"UnsupportedOperation",…}]}`.

**The Lambda authorizer (`AWS_LAMBDA`).**

- **The event.** It is AppSync's shape:
  `{ authorizationToken, requestContext: { apiId, accountId, requestId, operation, channelNamespaceName, channel }, requestHeaders }`.
  The channel and namespace are `null` on `EVENT_CONNECT`. `channel` is normalized with its leading slash
  (`/chat/*` for a wildcard subscription). `requestHeaders` are the HTTP request's headers, or the WebSocket
  authorization object.
- **The answer.** `isAuthorized` must be exactly `true`. `handlerContext` is logged (there are no handlers). A failure
  refuses and is not cached: a throw (`X-Amz-Function-Error`), a non-2xx answer, a timeout, an unreachable endpoint,
  or an answer that is not JSON.
- **The cache.** The answer is cached for `ttlOverride` seconds, else `authorizerResultTtlInSeconds`, capped at 3600;
  0 means no cache. The key is the API, operation, token and channel. There is no channel for `EVENT_CONNECT`, and a
  wildcard counts as written. Refusals are cached too.

**Hosts.** In `single` routing (the default), any host is the API. In `host` routing, the templates name it.

**`GET /health`.** It answers `{"status":"ok","apis":[…],"subscriptions":n}` on every listener, whatever the host.

## Confirmed and inferred protocol facts

**Confirmed** means written in the AWS documentation, or measured against real AWS by the MiniStack pull requests
cited. **Inferred** means chosen here without such a source.

| Fact | Status | Source |
|---|---|---|
| Subprotocols `aws-appsync-event-ws` + `header-<base64url JSON>`; `host` is the HTTP endpoint's | Confirmed | [WebSocket protocol](https://docs.aws.amazon.com/appsync/latest/eventapi/event-api-websocket-protocol.html) |
| `connection_init` optional; `connection_ack` with `connectionTimeoutMs` 300000; `ka` every 60 s; 24 h maximum connection | Confirmed | same |
| `subscribe`/`subscribe_success`/`subscribe_error {errors:[{errorType,message}]}`; `unsubscribe_success`; `unsubscribe_error` `UnknownOperationError` "Unknown operation id …"; `publish_success {successful:[{identifier,index}], failed}`; `publish_error`; `broadcast_error` | Confirmed | same |
| id pattern `^[a-zA-Z0-9-_+]{1,128}$`; channel regex (1–5 segments of 1–50 alnum + dash, case-sensitive); ≤ 5 events, each a stringified JSON value | Confirmed | same, and [Publish via HTTP](https://docs.aws.amazon.com/appsync/latest/eventapi/publish-http.html) |
| IAM over WebSocket signs `POST <http endpoint>/event` with body `{}` (connect), `{"channel":…}` (subscribe), `{"channel":…,"events":…}` (publish) | Confirmed (shape); the exact publish body serialization is inferred | WebSocket protocol |
| Wildcard `*` only at the end of a channel path | Confirmed | [Create an Event API tutorial](https://docs.aws.amazon.com/appsync/latest/eventapi/create-event-api-tutorial.html) |
| `/ns/*` matches any depth below; not `/ns` itself | Depth inferred from the tutorial (a `/default/*` subscriber receives `/default/greetings/tutorial`); "not the prefix itself" is inferred | same |
| Events of at most 240 KB | Confirmed | [Concepts](https://docs.aws.amazon.com/appsync/latest/eventapi/event-api-concepts.html) |
| Namespace = first segment; only declared namespaces publish or subscribe; per-namespace modes override API defaults | Confirmed | [Channel namespaces](https://docs.aws.amazon.com/appsync/latest/eventapi/channel-namespaces.html), [Authorization](https://docs.aws.amazon.com/appsync/latest/eventapi/configure-event-api-auth.html) |
| Lambda event shape; `EVENT_CONNECT` has null channel and namespace; `isAuthorized` / `handlerContext` (flat strings) / `ttlOverride` (0 = no cache); a throw or `{}` refuses; cache key API + operation + token (+ channel, a wildcard taken literally); `identityValidationExpression` checked before invoking; 10 s timeout | Confirmed | [Authorization, AWS_LAMBDA](https://docs.aws.amazon.com/appsync/latest/eventapi/configure-event-api-auth.html) |
| `authorizerResultTtlInSeconds` defaults to 0 (no cache), maximum 3600; `authorizerUri` may be an ARN, a version ARN or an alias ARN | Confirmed | [LambdaAuthorizerConfig](https://docs.aws.amazon.com/appsync/latest/APIReference/API_LambdaAuthorizerConfig.html) |
| HTTP publish answers `200 {"failed":[],"successful":[{"identifier","index"}]}` | Confirmed (AWS console example, measured) | [MiniStack #2264](https://github.com/ministackorg/ministack/pull/2264) |
| HTTP errors: 401 bare `UnauthorizedException` (no credential, unknown namespace, unsigned on IAM); 401 with "You are not authorized to make this call." (wrong key); 400 "Invalid Channel Format" (space, wildcard); 400 "Input exceeded 5 event limit"; 400 "Missing channel" / "Missing events"; `SerializationException` texts with `message` first; 404 `UnknownOperationException` / `ResourceNotFoundException`; `x-amzn-ErrorType` | Confirmed (measured on AWS, 2026-10) | [MiniStack #2264](https://github.com/ministackorg/ministack/pull/2264), [#2400](https://github.com/ministackorg/ministack/pull/2400) |
| Wrong SigV4 secret → 400 `BadRequestException` "The request signature we calculated does not match…" | Confirmed (measured) | [MiniStack #2400](https://github.com/ministackorg/ministack/pull/2400) |
| `data.event` is the event's JSON text as a string, one `data` frame per event | **Inferred, and the guide disagrees.** The guide's one example shows `"event": ["\"my event content\""]` (an array). AWS's own blog code reads `JSON.parse(data.event)`, and other emulators send a string. Default `string`; `DATA_EVENT_FORMAT=array` gives the guide's form. Both native runtimes read either (`conformance/realtime.json`). | WebSocket protocol; [AWS blog](https://aws.amazon.com/blogs/mobile/building-real-time-apps-with-aws-appsync-events-websocket-publishing/) |
| A refused connect: socket opens, `connection_error {errors:[{errorType:"UnauthorizedException",message}]}` after the first message, close 1008 | **Inferred.** Not documented for Events. `CONNECTION_DENIAL=http` gives a 401 handshake instead. Both native runtimes handle both (`handshakeRejected`, `connection_error`). | none |
| WebSocket errorTypes for invalid channel (`BadRequestException` "Invalid Channel Format"), unknown namespace (`UnauthorizedException`), duplicated id (`BadRequestException`), unknown frame type (`error` / `UnsupportedOperation`), invalid JSON | **Inferred**, mirrored from the HTTP answers | none |
| Mode selection: `x-api-key` → API_KEY; SigV4 `Authorization` → IAM (when IAM is allowed); other `Authorization` → Lambda | Inferred from the per-mode headers and the "circumventing SigV4 … as the Lambda token" note | Authorization page |
| HTTP: event not valid JSON or over 240 KB → listed under `failed` with `code`/`errorMessage` | **Inferred** (field names as MiniStack emits them, not AWS-measured) | none |
| `strict` 403s (`UnrecognizedClientException`, `InvalidSignatureException`, `IncompleteSignatureException`) | Inferred (generic AWS SigV4 errors, not measured on AppSync) | none |
| `requestHeaders` content (the HTTP headers / the WS authorization object) | Inferred; the guide only shows `{"header": "value"}` | Authorization page |

## Differences from AWS

- **Authorization modes.** No `AMAZON_COGNITO_USER_POOLS` or `OPENID_CONNECT`; a configuration naming them is refused.
  No IAM policy evaluation: a valid (or, in `shape`, well-formed) signature is enough for every operation.
- **Handlers and data sources.** No namespace handlers (`onPublish` / `onSubscribe`) and no data source integrations.
  `handlerContext` is only logged.
- **SigV4.** `shape` (the default) checks no cryptography. `strict` checks keys only against `SIGV4_CREDENTIALS`, not
  against IAM. `x-amz-security-token` is signed when present but never validated.
- **Control plane.** None: no API keys lifecycle or expiry, no custom domains. Configuration changes need a restart,
  so there is no propagation delay.
- **Persistence and limits.** Nothing is persisted, there is no replay or ordering guarantee across connections, and
  no throttling. Only the per-publish limits are enforced (5 events, 240 KB, the channel rules).
- **Message handling.** Messages of one connection are handled strictly one after the other: a slow authorizer call
  delays that connection's next frames. AWS may process them concurrently.
- **TLS.** `wss://` and `https://` need `HTTPS_PORT`, and the certificate is self-signed. The default setup uses
  plain `http://` and `ws://`; the proxy (`PROXY_PORT`) is only for a client that insists on an AWS-shaped `https`
  host.
- **Inferred behaviour.** The inferred rows in the table above (refused connect, `data.event` shape, WebSocket
  errorTypes) can differ from AWS. Each one is a setting or a single place in the code.

## Logs

The emulator writes one JSON line per event to stdout, with `time`, `level` (`info`, or `warn` for a refusal) and
`event`:

- `connect` / `connect_denied`;
- `subscribe` / `subscribe_denied`;
- `unsubscribe`;
- `publish` / `publish_denied`, with `transport` set to `http` or `websocket`;
- `disconnect`;
- `authorizer_invoked`, with `function`, `operation`, `authorized`, `ttlSeconds`, `durationMilliseconds` and the
  failure `reason`;
- `proxy_connect` / `proxy_denied`;
- `protocol_error`, `request_rejected`, `emulator_started`, `emulator_stopped`.

Each line also carries `apiId`, `connectionId`, `channel`, `mode` and, on a refusal, the `reason`. Tokens and
signatures are never written.

## Documentation

Options, API reference and examples:

**https://tury.dev/libs/aws-appsync-events-emulator**

## Development

```sh
pnpm install --registry=https://registry.npmjs.org/
pnpm typecheck          # tsc -p tsconfig.json --noEmit (sources and tests)
pnpm build              # tsc -p tsconfig.build.json → dist/
pnpm check              # biome
./node_modules/.bin/vitest run test/unit/channel.test.ts   # one file at a time
```

- **`test/unit`** covers the channel rules, host routing, SigV4 (checked against `@smithy/signature-v4`), the
  configuration, the Lambda authorizer cache and the `header-` decoding.
- **`test/integration`** starts the emulator in-process:
  - `http-publish`: every HTTP answer above, plus `strict` and `host` routing;
  - `realtime`: connect, ack, ka, deny, subscribe allow and deny through a fake Invoke endpoint, wildcard fan-out,
    publishes from clients, unsubscribe, the TTL cache, and `CONNECTION_DENIAL=http` with `DATA_EVENT_FORMAT=array`;
  - `native-conformance`: `native-molda/conformance/realtime.json` against the server;
  - `notifications-interoperability`: `@turystack/nestjs-notifications`' `AppSyncRealtimePublisher` (sibling sources,
    `strict` SigV4) and `createRealtimeAuthorizer` as the Lambda behind the fake Invoke endpoint, in both setups: the
    default plain `http://…/event` with `REALTIME_EVENTS_REGION` (no proxy, no certificate; a publish signed for
    another region is refused), and the optional proxy over HTTPS. In each, a child Node process also publishes with
    the package's built `dist` and only environment variables.

## License

[MIT](https://github.com/turystack/aws-appsync-events-emulator/blob/main/LICENSE) © Turystack
