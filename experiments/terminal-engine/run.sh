#!/bin/bash
set -euo pipefail
umask 022
cd "$(dirname "$0")/../.."
out=$PWD/test-results
mkdir -p "$out"
printf '{"Replace":{"%s/internal/terminal/lab_test.go":"%s/experiments/terminal-engine/lab_test.go.in"}}\n' "$PWD" "$PWD" > "$out/lab.json"
GOMAXPROCS=2 go test -overlay="$out/lab.json" -c -o "$out/lab" ./internal/terminal
cd "$out"
root=$(mktemp -d ./lab-root.XXXXXX)
cleanup(){
 if [[ -n ${cid:-} ]]; then docker rm -f "$cid" >/dev/null; fi
 if [[ -n ${image:-} ]]; then docker image rm "$image" >/dev/null; fi
 rm -rf "$root"
}
trap cleanup EXIT
mkdir "$root/tmp"
cp lab "$root/"
if [[ -n ${LAB_VTERM:-} ]]; then
 archive=libvterm-0.3.3.tar.gz
 echo "09156f43dd2128bd347cbeebe50d9a571d32c64e0cf18d211197946aff7226e0  $archive" | sha256sum -c -
 mkdir "$root/src"
 tar -C "$root/src" --strip-components=1 --no-same-owner -xzf "$archive"
 musl-gcc -Os -static -s -I"$root/src/include" "$root/src/src/"*.c ../experiments/terminal-engine/vterm.c -o "$root/vterm"
 stat -c 'Standalone vterm probe %s bytes' "$root/vterm"
 rm -rf "$root/src"
fi
if [[ -n ${LAB_CVT:-} ]]; then
 mkdir -p cvt
 cp ../experiments/terminal-engine/cvt.go.in cvt/main.go
 cp ../experiments/terminal-engine/cvt.mod cvt/go.mod
 cp ../experiments/terminal-engine/cvt.sum cvt/go.sum
 (cd cvt && CGO_ENABLED=0 go build -mod=readonly -ldflags='-s -w' -o "../$root/cvt" .)
 stat -c 'Standalone CVT probe %s bytes' "$root/cvt"
fi
ldd lab | awk '$3~/^\// {print $3} $1~/^\// {print $1}' | xargs cp -L --parents -t "$root"
image=$(tar -C "$root" -cf - . | docker import -)
cid=$(docker create --network none --cpus=2 --memory=512m --memory-swap=512m -e LAB_CVT="${LAB_CVT:-}" -e LAB_VTERM="${LAB_VTERM:-}" -e GOMAXPROCS=2 "$image" /lab -test.v -test.run '^TestLab' -test.bench "${BENCH:-^Benchmark(Lab|Rows|Native|Journal)$}" -test.benchmem -test.benchtime "${TIME:-3x}" -test.cpuprofile=/cpu -test.memprofile=/heap -test.blockprofile=/block -test.mutexprofile=/mutex)
docker start -a "$cid" | tee lab.log
[[ $(docker inspect -f '{{.State.ExitCode}}' "$cid") == 0 ]]
for p in cpu heap block mutex;do docker cp "$cid:/$p" "lab.$p";done
