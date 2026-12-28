# The AppSync Events emulator: a small Node image, run as the unprivileged
# `node` user. Build from this folder: docker build -t aws-appsync-events-emulator .

FROM node:24.11.1-alpine3.22 AS build
WORKDIR /build
RUN corepack enable
COPY package.json pnpm-lock.yaml tsconfig.json tsconfig.build.json ./
RUN pnpm install --frozen-lockfile --registry=https://registry.npmjs.org/
COPY src ./src
RUN pnpm run build && pnpm prune --prod --ignore-scripts

FROM node:24.11.1-alpine3.22
# openssl generates the HTTPS certificate on the first start.
RUN apk add --no-cache openssl \
	&& mkdir -p /certificates \
	&& chown node:node /certificates
WORKDIR /app
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
COPY package.json ./
COPY scripts ./scripts
ENV NODE_ENV=production \
	HTTP_PORT=4580
USER node
EXPOSE 4580 4581 4582
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=12 \
	CMD node -e "fetch('http://127.0.0.1:' + (process.env.HTTP_PORT || 4580) + '/health').then((response) => process.exit(response.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
