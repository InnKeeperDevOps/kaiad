# syntax=docker/dockerfile:1.7
# Build the kaiad-operator manager binary.
# Base images are pinned as tag@sha256 (multi-arch index digest). To
# refresh, resolve the same tag's current index digest and replace it:
#   docker buildx imagetools inspect golang:1.26.12   # "Digest:" line
#   crane digest gcr.io/distroless/static:nonroot
FROM golang:1.26.12@sha256:32e4116251cf38ec753a68834050bf4c973d3fd6678ffc02a0d932d1bcd4b0f3 AS build
WORKDIR /workspace

# Copy go.mod / go.sum first to maximize layer caching.
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,target=/go/pkg/mod \
    go mod download

# Copy the rest of the source.
COPY api/ api/
COPY cmd/ cmd/
COPY internal/ internal/

# Static build, no cgo, stripped.
RUN --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,target=/go/pkg/mod \
    CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /out/manager ./cmd/manager

FROM gcr.io/distroless/static:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
WORKDIR /
COPY --from=build /out/manager /manager
USER 65532:65532
ENTRYPOINT ["/manager"]
