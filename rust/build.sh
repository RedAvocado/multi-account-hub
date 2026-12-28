#!/usr/bin/env bash
# Build in a staging checkout as the service owner. Never replace enabled addons.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --enable ) ]]; then
    echo "Usage: $0 [--enable]" >&2
    exit 2
fi
for marker in hub-{scan,publish}.enabled; do
    if [[ -e "$marker" || -L "$marker" ]]; then
        echo "Already enabled. Build in a fresh staging checkout." >&2
        exit 1
    fi
done
opts=()
case "$(uname -s)" in
    Linux) lib=libhub_scan.so; hash=(sha256sum) ;;
    Darwin) lib=libhub_scan.dylib; hash=(shasum -a 256); opts=(-C link-arg=-Wl,-undefined,dynamic_lookup) ;;
    *) echo "Linux or macOS required" >&2; exit 1 ;;
esac
stage=$(mktemp -d .build.XXXXXXXX)
cleanup() {
    for file in "$stage"/*; do
        if [[ -f "$file" ]]; then unlink "$file"; fi
    done
    rmdir "$stage"
}
trap cleanup EXIT
cargo build --release --offline --locked
cp "${CARGO_TARGET_DIR:-target}/release/$lib" "$stage/hub_scan.node"
rustc --edition=2021 --crate-type cdylib -C opt-level=3 -C panic=abort \
    "${opts[@]}" -o "$stage/hub_publish.node" publish.rs
if [[ "$(uname -s)" == Linux ]]; then strip --strip-debug "$stage/hub_publish.node"; fi
for addon in scan publish; do
    target="hub_$addon.node"
    chmod 500 "$stage/$target"
    mv "$stage/$target" "$target"
done
if [[ "${1:-}" == --enable ]]; then
    for addon in scan publish; do
        marker="hub-$addon.enabled"
        "${hash[@]}" "hub_$addon.node" | cut -d ' ' -f1 > "$stage/$marker"
        chmod 600 "$stage/$marker"
        mv "$stage/$marker" "$marker"
    done
fi
