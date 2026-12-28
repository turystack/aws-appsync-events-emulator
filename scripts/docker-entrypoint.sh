#!/bin/sh
# The image's entry point. With HTTPS_PORT and no certificate given, one is
# generated into $TLS_DIRECTORY (default /certificates) on the first start
# and reused on the next: mount that directory to hand certificate.pem to the
# clients (NODE_EXTRA_CA_CERTS).
set -eu

if [ -n "${HTTPS_PORT:-}" ] && [ -z "${TLS_CERTIFICATE_FILE:-}" ]; then
	directory="${TLS_DIRECTORY:-/certificates}"

	if [ ! -f "$directory/certificate.pem" ] || [ ! -f "$directory/key.pem" ]; then
		sh /app/scripts/generate-certificate.sh "$directory"
	fi

	export TLS_CERTIFICATE_FILE="$directory/certificate.pem"
	export TLS_KEY_FILE="$directory/key.pem"
fi

exec node /app/dist/main.js
