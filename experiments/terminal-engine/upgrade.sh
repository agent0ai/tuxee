#!/bin/bash
set -euo pipefail
umask 022
cd "$(dirname "$0")/../.."
mkdir -p test-results
root=$(mktemp -d test-results/upgrade.XXXXXX)
cleanup(){
 if [[ -n ${cid:-} ]]; then docker rm -f "$cid" >/dev/null; fi
 if [[ -n ${image:-} ]]; then docker image rm "$image" >/dev/null; fi
 rm -rf "$root"
}
trap cleanup EXIT
cp experiments/terminal-engine/upgrade.go.in "$root/main.go"
CGO_ENABLED=0 go build -o "$root/check" "$root/main.go"
rm "$root/main.go"
if [[ ${DETACH_PROBE:-0} == 1 ]]; then
 [[ -n ${SCALE:-} && ${VERSION:-new} == new && ${GC_PROBE:-0} == 0 ]]
 mkdir "$root/overlay"
 python3 experiments/terminal-engine/detach.py "$root/overlay"
 go build -overlay="$root/overlay/overlay.json" -o "$root/new" ./cmd/tuxee
 rm -r "$root/overlay"
 cp "$root/new" "$root/old"
elif [[ ${GC_PROBE:-0} == 1 ]]; then
 [[ -n ${SCALE:-} && -n ${BASE_TREE:-} ]]
 for ver in old new; do
  tree=$PWD
  if [[ $ver == old ]]; then tree=$BASE_TREE; fi
  printf '{"Replace":{"%s/cmd/tuxee/scale_gc.go":"%s/experiments/terminal-engine/gc.go.in"}}\n' "$tree" "$PWD" > "$root/overlay.json"
  go -C "$tree" build -overlay="$PWD/$root/overlay.json" -o "$PWD/$root/$ver" ./cmd/tuxee
 done
 rm "$root/overlay.json"
else
 cp test-results/{old,new} "$root/"
fi
mkdir -p "$root"/{etc/pam.d,run,root,home,tmp,bin,var/lib}
chmod 1777 "$root/tmp"
pam=(/lib/*-linux-gnu/security/pam_unix.so)
bins=(/sbin/unix_chkpwd /usr/sbin/unix_chkpwd /bin/bash /bin/sleep /usr/bin/stty /usr/sbin/chpasswd "${pam[@]}")
if [[ ${TUI:-0} == 1 ]]; then
 bins+=(/usr/bin/{less,micro,tmux})
 cp -rL --parents -t "$root" /usr/lib/locale/C.utf8
 cat > "$root/pane" <<'PANE'
set -eu
stty raw -echo
state=PANE
while :; do
 printf '%s!\r\n' "$state"
 IFS= read -r -N1 key
 state+=$key
done
PANE
 cp -L --parents -t "$root" /usr/share/terminfo/x/xterm-256color
 printf 'PAGER%03d\n' {1..100} > "$root/pages"
fi
if [[ ${MEDIA:-0} == 1 ]]; then
 bins+=(/usr/bin/{cat,dirname,mkfifo,xclip,xmessage,xkbcomp,dbus-daemon,matchbox-window-manager} /usr/local/bin/tuxee-{Xvnc,vncpasswd})
 cp -a --parents -t "$root" /usr/local/bin/tuxee-{pulseaudio,pacat} /usr/local/lib/tuxee-audio \
  /usr/share/{X11/xkb,X11/locale,dbus-1/session.conf,matchbox,themes/Default,fonts/truetype/dejavu}
 mkdir -p "$root"/{etc/fonts,var/lib/xkb,var/cache/fontconfig}
 echo '<fontconfig><dir>/usr/share/fonts</dir><cachedir>/tmp/fonts</cachedir></fontconfig>' > "$root/etc/fonts/fonts.conf"
 echo 0123456789abcdef0123456789abcdef > "$root/etc/machine-id"
 audio=/usr/local/lib/tuxee-audio
 LD_LIBRARY_PATH="$audio/lib:$audio/lib/pulseaudio:$audio/lib/pulseaudio/modules" \
  ldd "$audio"/bin/{pulseaudio,pacat} "$audio"/lib/pulseaudio/modules/*.so | \
  awk '$3~/^\/(usr\/)?lib/ {print $3}' | sort -u | xargs cp -L --parents -t "$root"
fi
cp -L --parents -t "$root" "${bins[@]}"
ln -s bash "$root/bin/sh"
ldd "${bins[@]}" "$root"/{old,new} | awk '$3~/^\// {print $3} $1~/^\// && NF>1 {print $1}' | sort -u | xargs cp -L --parents -t "$root"
printf 'auth required %s\naccount required %s\n' "${pam[0]}" "${pam[0]}" > "$root/etc/pam.d/other"
cp "$root/etc/pam.d/other" "$root/etc/pam.d/login"
cat > "$root/probe" <<'PROBE'
set -eu
stty raw -echo
sleep 1800 &
echo "$$ $!" > "$HOME/jobs-$1"
case $1 in
 history|delta) printf 'row%05d\r\n' {1..5000} ;;
 rich) printf -v rows 'row%05d\r\n' {1..5000}; printf '%s' "$rows"; unset rows; printf 'e\314\201\033]8;;https://example.invalid\033\\link\033]8;;\033\\\033[?1049h\033[4mALT_RICH\033[0m\r\n' ;;
 alt) printf '\033[?1049h' ;;
esac
n=0
while :; do
 if [[ $1 != delta ]]; then
  printf '\033[6n'
  IFS= read -r -t 30 -d R reply
  [[ $reply =~ ^$'\033'\[[0-9]+\;[0-9]+$ ]] || exit 2
 fi
 printf 'PASS-%d-%s\r\n' "$n" "$1"
 if [[ $1 == partial ]]; then printf '\033[3'; fi
 IFS= read -r -N1 key
 [[ $key == x && $PWD == "$HOME" && $PROBE == "$1" ]] || exit 3
 if [[ $1 == partial ]]; then printf '1mRED\033[0m'; fi
 ((++n))
done
PROBE
chmod 755 "$root"
printf "passwd: files\ngroup: files\nshadow: files\n" > "$root/etc/nsswitch.conf"
echo fixture > "$root/upgrade-sandbox"
image=$(tar -C "$root" -cf - . | docker import -)
storage=()
if [[ ${STORAGE_FAULT:-0} == 1 ]]; then
 storage=(--tmpfs /home:rw,size=16m,mode=755 -e STORAGE_FAULT=1)
 if [[ ${READONLY_HOME:-0} == 1 ]]; then
  storage+=(--cap-add=SYS_ADMIN -e READONLY_HOME=1)
 fi
fi
cid=$(docker create "${storage[@]}" --init --cap-add=SYS_PTRACE --network none --cpus="${CPUS:-2}" --memory="${RAM:-512m}" --memory-swap="${RAM:-512m}" -e RICH="${RICH:-0}" -e RICH_VIEWER="${RICH_VIEWER:-0}" -e LIVE_LOAD="${LIVE_LOAD:-}" -e LIVE_SECONDS="${LIVE_SECONDS:-8}" -e SOAK_ROUNDS="${SOAK_ROUNDS:-0}" -e IDLE_DIAL="${IDLE_DIAL:-0}" -e TUI="${TUI:-0}" -e MEDIA="${MEDIA:-0}" -e CREATE_STORM="${CREATE_STORM:-0}" -e ENTROPY="${ENTROPY:-0}" -e DOWN_KIB="${DOWN_KIB:-0}" -e GC_PROBE="${GC_PROBE:-0}" -e INTERRUPT="${INTERRUPT:-0}" -e PACKED="${PACKED:-1}" -e SCALE="${SCALE:-}" -e VERSION="${VERSION:-new}" -e DENSE_PASSES="${DENSE_PASSES:-0}" -e LINES="${HISTORY_ROWS:-0}" -e COLS="${COLS:-80}" -e GOMAXPROCS="${CPUS:-2}" "$image" /check)
docker start -a "$cid"
[[ $(docker inspect -f '{{.State.ExitCode}}' "$cid") == 0 ]]
