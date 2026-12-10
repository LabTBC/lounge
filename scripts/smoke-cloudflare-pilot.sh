#!/usr/bin/env bash
set -euo pipefail

origin="${LOUNGE_SMOKE_ORIGIN:-https://lounge.hosts.mx}"
origin="${origin%/}"

case "$origin" in
  https://*) ;;
  *)
    echo "LOUNGE_SMOKE_ORIGIN must be an HTTPS origin" >&2
    exit 2
    ;;
esac

headers="$(mktemp)"
body="$(mktemp)"
trap 'rm -f "$headers" "$body"' EXIT

check_public_endpoint() {
  local path="$1"
  local expected_content_type="$2"
  local content_type

  content_type="$(curl --fail --silent --show-error --location \
    --retry 5 --retry-all-errors --connect-timeout 10 --max-time 30 \
    --dump-header "$headers" --output "$body" --write-out '%{content_type}' \
    "$origin$path")"

  case "$content_type" in
    "$expected_content_type"*) ;;
    *)
      echo "$path returned unexpected content type: ${content_type:-missing}" >&2
      exit 1
      ;;
  esac

  test -s "$body" || {
    echo "$path returned an empty response body" >&2
    exit 1
  }
  echo "Healthy: $path ($content_type)"
}

check_mcp_challenge() {
  local status=""

  for attempt in 1 2 3 4 5 6; do
    : >"$headers"
    status="$(curl --silent --show-error --location --connect-timeout 10 --max-time 30 \
      --dump-header "$headers" --output /dev/null --write-out '%{http_code}' \
      "$origin/mcp" || true)"

    if [[ "$status" == "401" ]] && grep -Fqi 'www-authenticate: Bearer realm="OAuth"' "$headers"; then
      echo "Healthy: /mcp returns the OAuth challenge"
      return
    fi

    sleep 2
  done

  echo "/mcp did not return the expected OAuth challenge (last status: ${status:-curl failure})" >&2
  exit 1
}

check_public_endpoint "/" "text/html"
check_public_endpoint "/v1/public/rooms" "application/json"
check_mcp_challenge
