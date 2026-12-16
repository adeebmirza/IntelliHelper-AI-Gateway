#!/bin/sh
# Start Redis with a password file and a TLS listener. Plaintext port 0.
# The password is written to a mode-0600 config and is not printed.
set -eu

if [ -z "${REDIS_PASSWORD:-}" ]; then
  echo "REDIS_PASSWORD is required" >&2
  exit 1
fi

case "$REDIS_PASSWORD" in
  *[!A-Za-z0-9_./@+-]*)
    echo "REDIS_PASSWORD has a character this entrypoint will not write into redis.conf" >&2
    exit 1
    ;;
esac

umask 077
openssl req -x509 -nodes -newkey rsa:2048 \
  -keyout /tmp/redis.key \
  -out /tmp/redis.crt \
  -days 365 \
  -subj "/CN=redis" \
  >/dev/null 2>&1

cat > /tmp/redis.conf <<EOF
bind 0.0.0.0
protected-mode yes
port 0
tls-port 6379
tls-cert-file /tmp/redis.crt
tls-key-file /tmp/redis.key
tls-auth-clients no
tls-protocols "TLSv1.2 TLSv1.3"
requirepass ${REDIS_PASSWORD}
EOF
chmod 600 /tmp/redis.conf /tmp/redis.key /tmp/redis.crt

exec redis-server /tmp/redis.conf
