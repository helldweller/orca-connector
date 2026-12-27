#!/usr/bin/env bash
# Builds the image for each platform, starts it, and checks /connected and `token issue`.
# Another platform than your own needs QEMU emulation.
set -euo pipefail
cd "$(dirname "$0")/.."

docker buildx inspect image >/dev/null 2>&1 || docker buildx create --name image >/dev/null
trap 'docker rm -f image-check >/dev/null 2>&1 || true' EXIT

for arch in ${@:-amd64 arm64}; do
  echo "== linux/$arch"
  docker buildx build --builder image --platform "linux/$arch" --load -t "orca-connector:check-$arch" .
  docker rm -f image-check >/dev/null 2>&1 || true
  docker run -d --name image-check --platform "linux/$arch" -p 127.0.0.1::8787 "orca-connector:check-$arch" >/dev/null
  address=$(docker port image-check 8787/tcp)
  if ! curl -fsS --retry 60 --retry-delay 1 --retry-all-errors "http://$address/connected"; then
    docker logs image-check
    exit 1
  fi
  echo
  docker exec image-check node -p process.arch
  docker exec image-check orca-connector token issue test >/dev/null
done
