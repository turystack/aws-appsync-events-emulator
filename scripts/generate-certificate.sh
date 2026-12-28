#!/bin/sh
# A self-signed certificate for the emulator's HTTPS listener, acting as its
# own authority (CA:TRUE): a client trusts it with NODE_EXTRA_CA_CERTS.
# Usage: generate-certificate.sh <directory> — writes certificate.pem and
# key.pem there. Names: localhost, 127.0.0.1, the AppSync hosts of $REGION
# (*.appsync-api.<region>.amazonaws.com, *.appsync-realtime-api.…), their
# *.localhost twins, and $TLS_HOSTNAMES (comma-separated) when set.
set -eu

directory="$1"
region="${REGION:-us-east-1}"
names="DNS:localhost,IP:127.0.0.1,DNS:*.appsync-api.${region}.amazonaws.com,DNS:*.appsync-realtime-api.${region}.amazonaws.com,DNS:*.appsync-api.localhost,DNS:*.appsync-realtime-api.localhost"

if [ -n "${TLS_HOSTNAMES:-}" ]; then
	for name in $(echo "$TLS_HOSTNAMES" | tr ',' ' '); do
		names="${names},DNS:${name}"
	done
fi

mkdir -p "$directory"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 825 \
	-keyout "$directory/key.pem" \
	-out "$directory/certificate.pem" \
	-subj "/CN=aws-appsync-events-emulator" \
	-addext "subjectAltName=${names}" \
	-addext "basicConstraints=critical,CA:TRUE" \
	-addext "keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign" \
	-addext "extendedKeyUsage=serverAuth" 2>/dev/null
chmod 644 "$directory/certificate.pem"
chmod 600 "$directory/key.pem"
