# MinIO client (mc) in the Tugra agent image

/usr/local/bin/mc in this image is the unmodified upstream MinIO client release binary. It runs as a separate
program and is not linked into Tugra code.

- Upstream: https://github.com/minio/mc
- Release: RELEASE.2025-08-13T08-35-41Z (source commit 7394ce0dd2a80935aded936b09fa12cbb3cb8096)
- License: GNU Affero General Public License v3.0 or later (LICENSE in this folder). Notices: NOTICE and CREDITS.
- Binary sha256: linux/amd64 01f866e9c5f9b87c2b09116fa5d7c06695b106242d829a8bb32990c00312e891,
  linux/arm64 14c8c9616cfce4636add161304353244e8de383b2e2752c0e9dad01d4c27c12c

## Corresponding source

The complete corresponding source for this binary, including the source of every Go module dependency at the
linked versions and build instructions, is available at no charge from:

https://github.com/SimerayCom/tugra/releases/download/mc-RELEASE.2025-08-13T08-35-41Z/mc-corresponding-source-RELEASE.2025-08-13T08-35-41Z.tar.gz

The upstream source of the release is also at https://github.com/minio/mc/tree/RELEASE.2025-08-13T08-35-41Z.
