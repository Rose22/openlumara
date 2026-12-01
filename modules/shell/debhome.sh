#!/bin/bash
set -u
OPT="$HOME/opt"; BIN="$HOME/bin"; NMGBIN="$HOME/.npm-global/bin"; MAN="$OPT/.debhome"
mkdir -p "$OPT" "$BIN" "$MAN" "$NMGBIN"
SHIM="$(readlink -f "${BASH_SOURCE[0]}")"
ME="$(basename "$0")"

probe_net() {
  local host
  host="$(printf '%s' "${1:-}" | sed -n -E 's~^https?://([^/]*@)?([^/:]+).*~\2~p')"
  [ -n "$host" ] || host="deb.debian.org"
  python3 -c 'import socket,sys
try:
    socket.create_connection((sys.argv[1],80),timeout=4).close()
except Exception:
    sys.exit(1)' "$host" 2>/dev/null
}

link_bin() {
  local src="$1" b d syspath
  b="$(basename "$src")"
  case "$b" in apt|apt-get) return 0 ;; esac
  syspath="/${src#"$OPT"/}"
  for d in "$BIN" "$NMGBIN"; do
    {
      echo '#!/bin/sh'
      echo ': "${TERM:=xterm}"; export TERM'
      if [ -z "$SHIM" ] || [ "$b" = "proot" ]; then
        echo "export LD_LIBRARY_PATH=\"$OPT/usr/lib/x86_64-linux-gnu:$OPT/usr/lib:$OPT/lib:\${LD_LIBRARY_PATH}\""
        printf 'exec "%s" "$@"\n' "$src"
      else
        echo "if [ -n \"\${DH_NO_PROOT:-}\" ]; then"
        echo "  export LD_LIBRARY_PATH=\"$OPT/usr/lib/x86_64-linux-gnu:$OPT/usr/lib:$OPT/lib:\${LD_LIBRARY_PATH}\""
        printf '  exec "%s" "$@"\n' "$src"
        echo "fi"
        printf 'exec "%s" run "%s" "$@"\n' "$SHIM" "$syspath"
      fi
    } > "$d/$b"
    chmod +x "$d/$b"
  done
}

install_pkg() {
  local pkg="$1" tmp uris f name want got
  if dpkg -s "$pkg" >/dev/null 2>&1; then echo "$ME: $pkg is already installed system-wide"; return 0; fi
  if [ -f "$MAN/$pkg.files" ]; then echo "$ME: $pkg is already installed via debhome"; return 0; fi
  tmp="$(mktemp -d)"
  uris="$(/usr/bin/apt-get install --print-uris -qq --no-install-recommends "$pkg" 2>/dev/null | sed -n -E "s/^'([^']+)' .*/\1/p" | sed "s|^http://|https://|")"
  if ! probe_net "$(printf '%s\n' "$uris" | head -n1)"; then
    rm -rf "$tmp"
    echo "$ME: no network access - cannot download $pkg (internet is disabled for this sandbox; enable internet_access in the shell module settings and restart it)"
    return 1
  fi
  if [ -n "$uris" ]; then
    printf '%s\n' "$uris" | python3 -c 'import sys,urllib.request
for u in sys.stdin:
    u=u.strip()
    if not u: continue
    open(sys.argv[1]+"/"+u.rsplit("/",1)[1],"wb").write(urllib.request.urlopen(u,timeout=20).read())' "$tmp" 2>/dev/null
  fi
  if ! ls "$tmp"/*.deb >/dev/null 2>&1; then
    local deps
    deps="$(/usr/bin/apt-cache depends --recurse --no-recommends --no-suggests --no-conflicts --no-breaks --no-replaces --no-enhances "$pkg" 2>/dev/null | grep '^[a-z0-9]')"
    local d
    for d in $deps; do
      dpkg -s "$d" >/dev/null 2>&1 && continue
      (cd "$tmp" && /usr/bin/apt-get download "$d" >/dev/null 2>&1)
    done
  fi
  if ! ls "$tmp"/*.deb >/dev/null 2>&1; then
    rm -rf "$tmp"
    echo "$ME: could not resolve or download $pkg (typo? package needs a source not in the image lists?)"
    return 1
  fi
  for f in "$tmp"/*.deb; do
    name="$(dpkg-deb -f "$f" Package 2>/dev/null)"
    if [ -z "$name" ]; then
      rm -rf "$tmp"
      echo "$ME: unreadable package file - refusing to install $pkg"
      return 1
    fi
    want="$(/usr/bin/apt-cache show "$name" 2>/dev/null | awk '/^SHA256:/{print $2; exit}')"
    got="$(sha256sum "$f" | awk '{print $1}')"
    if [ -z "$want" ]; then
      rm -rf "$tmp"
      echo "$ME: no checksum on record for $name - refusing to install"
      return 1
    fi
    if [ "$want" != "$got" ]; then
      rm -rf "$tmp"
      echo "$ME: checksum mismatch for $name (expected $want, got $got) - refusing to install"
      return 1
    fi
  done
  for f in "$tmp"/*.deb; do
    name="$(dpkg-deb -f "$f" Package)"
    dpkg -c "$f" | awk '{print $NF}' > "$MAN/$name.files"
    dpkg -x "$f" "$OPT"
    sed 's|^\./||' "$MAN/$name.files" | grep -E '^(usr/)?(bin|games|sbin)/' | while read -r p; do [ -f "$OPT/$p" ] && link_bin "$OPT/$p"; done
  done
  rm -rf "$tmp"
  echo "$ME: installed $pkg (and dependencies) into $OPT"
}

relink_all() {
  local rel m b p
  ls "$MAN"/*.files 2>/dev/null | while read -r m; do
    sed 's|^\./||' "$m" | grep -E '^(usr/)?(bin|games|sbin)/' | while read -r rel; do
      p="$OPT/$rel"
      [ -f "$p" ] || continue
      b="${p##*/}"
      case "$b" in apt|apt-get) continue ;; esac
      [ -x "$BIN/$b" ] || link_bin "$p"
    done
  done
}

remove_pkg() {
  local pkg="$1" line
  if [ ! -f "$MAN/$pkg.files" ]; then echo "$ME: $pkg is not managed by debhome"; return 1; fi
  while read -r line; do rm -f "$OPT/$line" 2>/dev/null || true; done < "$MAN/$pkg.files"
  find "$BIN" "$NMGBIN" -xtype l -delete 2>/dev/null
  local d x
  for d in "$BIN" "$NMGBIN"; do
    for x in "$d"/*; do
      [ -f "$x" ] && ! [ -L "$x" ] && case "$(basename "$x")" in apt|apt-get) false ;; *) grep -q "exec \"$OPT/" "$x" 2>/dev/null ;; esac && rm -f "$x"
    done
  done
  find "$OPT" -mindepth 1 -type d -empty -delete 2>/dev/null
  rm -f "$MAN/$pkg.files"
  relink_all
  echo "$ME: removed $pkg"
}

list_pkgs() {
  echo "packages installed via debhome:"
  ls "$MAN" 2>/dev/null | sed 's/\.files$//' | sed 's/^/  /' || true
}

build_bindings() {
  local rel m
  ls "$MAN"/*.files 2>/dev/null | while read -r m; do
    sed 's|^\./||' "$m" | while read -r rel; do
      [ -n "$rel" ] || continue
      [ -e "$OPT/$rel" ] || continue
      [ -e "/$rel" ] && continue
      printf '%s\0' "$OPT/$rel:/$rel"
    done
  done
}

run_cmd() {
  local cmd="$1"; shift
  local p="" q
  case "$cmd" in
    /*) p="$cmd" ;;
    *)
      for q in usr/bin usr/games usr/sbin; do [ -x "$OPT/$q/$cmd" ] && { p="/$q/$cmd"; break; }; done
      [ -n "$p" ] || for q in /usr/local/bin /usr/bin; do [ -x "$q/$cmd" ] && { p="$q/$cmd"; break; }; done
      ;;
  esac
  if [ -z "$p" ]; then echo "$ME: run - $cmd not found in $OPT or system paths"; return 1; fi
  local pr=""
  for q in "$OPT/usr/bin/proot" /usr/bin/proot; do [ -x "$q" ] && { pr="$q"; break; }; done
  if [ -z "$pr" ]; then echo "$ME: run needs proot - install it first (apt install proot)"; return 1; fi
  local -a bargs=() b
  while IFS= read -r -d '' b; do bargs+=(-b "$b"); done < <(build_bindings)
  [ -n "${DH_VERBOSE:-}" ] && echo "$ME: running $p under proot (${#bargs[@]} bindings from debhome packages)"
  PROOT_NO_SECCOMP=1 LD_LIBRARY_PATH="$OPT/usr/lib/x86_64-linux-gnu:$OPT/usr/lib:$OPT/lib:${LD_LIBRARY_PATH:-}" exec "$pr" "${bargs[@]}" -0 "$p" "$@"
}

strip_flags() {
  DH_ARGS=()
  local a dd=0
  for a in "$@"; do
    if [ "$dd" = 1 ]; then DH_ARGS+=("$a"); continue; fi
    case "$a" in
      --) dd=1 ;;
      -*) ;;
      *) DH_ARGS+=("$a") ;;
    esac
  done
}

args=("$@")
cmd="${args[0]:-help}"
rest=("${args[@]:1}")
if [ "${#args[@]}" -gt 0 ] && [ "$cmd" != "--" ] && [ "${cmd#-}" != "$cmd" ]; then
  found=0
  newrest=()
  for a in "${args[@]}"; do
    if [ "$found" = 1 ]; then newrest+=("$a"); continue; fi
    case "$a" in
      -*) ;;
      --) ;;
      *) cmd="$a"; found=1 ;;
    esac
  done
  if [ "$found" = 1 ]; then
    rest=("${newrest[@]}")
  else
    T="/usr/bin/$ME"
    [ -x "$T" ] || T=/usr/bin/apt
    exec "$T" "${args[@]}"
  fi
fi
case "$cmd" in
  install|add)
    strip_flags "${rest[@]}"
    [ "${#DH_ARGS[@]}" -gt 0 ] || { echo "$ME: no packages specified (options like -y are accepted but unnecessary)"; exit 1; }
    for p in "${DH_ARGS[@]}"; do install_pkg "$p"; done ;;
  remove|purge)
    strip_flags "${rest[@]}"
    [ "${#DH_ARGS[@]}" -gt 0 ] || { echo "$ME: no packages specified (options like -y are accepted but unnecessary)"; exit 1; }
    for p in "${DH_ARGS[@]}"; do remove_pkg "$p"; done ;;
  list) list_pkgs ;;
  run)
    [ "${#rest[@]}" -gt 0 ] || { echo "$ME: run needs a command to execute"; exit 1; }
    run_cmd "${rest[@]}" ;;
  update) echo "$ME: package lists live on the read-only image rootfs - to refresh them, rebuild the image (shell_build on the host)" ;;
  search) exec /usr/bin/apt-cache search "${rest[@]}" ;;
  show|info) exec /usr/bin/apt-cache show "${rest[@]}" ;;
  download) exec /usr/bin/apt-get download "${rest[@]}" ;;
  *)
    T="/usr/bin/$ME"
    [ -x "$T" ] || T=/usr/bin/apt
    exec "$T" "${args[@]}" ;;
esac
