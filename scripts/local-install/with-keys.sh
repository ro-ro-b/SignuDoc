#!/bin/sh
set -eu
keys=/run/signudoc/keys
BETTER_AUTH_URL=$APP_URL
BETTER_AUTH_SECRET=$(cat "$keys/auth-secret")
DUAL_WORKSPACE_SECRET=$(cat "$keys/workspace-secret")
SETUP_TOKEN=$(cat "$keys/setup-token")
DATABASE_URL="postgres://signudoc:$(cat "$keys/db-password")@db:5432/signudoc"
EMAIL_DRIVER=${EMAIL_DRIVER:-capture}
PASSWORD_BREACH_CHECK=${PASSWORD_BREACH_CHECK:-off}
if [ "$EMAIL_DRIVER" = capture ]; then
  export RESEND_FROM_EMAIL="${RESEND_FROM_EMAIL:-dev@signudoc.localhost}"
fi
export BETTER_AUTH_URL BETTER_AUTH_SECRET DUAL_WORKSPACE_SECRET SETUP_TOKEN DATABASE_URL
export EMAIL_DRIVER PASSWORD_BREACH_CHECK
exec "$@"
