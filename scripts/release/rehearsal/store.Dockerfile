# An S3 store for the rehearsal, built from its own source at fixed versions and
# checked against Go's checksum database. Never part of a deployment.
FROM golang:1.25-bookworm AS build
RUN CGO_ENABLED=0 go install github.com/minio/minio@v0.0.0-20260212201848-7aac2a2c5b7c \
 && CGO_ENABLED=0 go install github.com/minio/mc@v0.0.0-20251106162529-77f82e18b540

FROM busybox:1.37
COPY --from=build /go/bin/minio /go/bin/mc /bin/
