#!/usr/bin/env bash
# Generate an agent bearer token. Give the token to the agent; put only the hash in policy.yaml.
set -euo pipefail
token=$(openssl rand -base64 48 | tr -d '\n=' | tr '+/' '-_')
hash=$(printf '%s' "$token" | sha256sum | cut -d' ' -f1)
printf 'token (give to agent, shown once): %s\ntoken_sha256 (policy.yaml):        %s\n' "$token" "$hash"
