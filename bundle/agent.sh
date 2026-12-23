#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT=${HOME:?}/.free-duckduck
NODE=$(node -p 'process.execPath')
OS=$(uname -s)
case $OS in
  Darwin) label=sh.duckduck.fd; unit=$HOME/Library/LaunchAgents/$label.plist ;;
  Linux) label=free-duckduck.service; unit=$HOME/.config/systemd/user/$label ;;
  *) echo 'Requires launchd or systemd --user.' >&2; exit 1 ;;
esac
managed() {
  [[ ! -L $unit && -f $unit ]] && grep -Fqx "$marker" "$unit"
}
marker='# Managed by Free DuckDuck bundle v1'
if [[ $OS == Darwin ]]; then marker='<!-- Managed by Free DuckDuck bundle v1 -->'; fi
if [[ -L $unit || -e $unit ]] && ! managed; then
  echo "Not modifying unmanaged $unit" >&2; exit 1
fi
render() {
  echo "$marker"
  if [[ $OS == Darwin ]]; then
    node - "$NODE" "$ROOT" "$label" <<'JS'
const [node, root, label] = process.argv.slice(2).map(s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'));
console.log(`<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${node}</string><string>${root}/server.mjs</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${root}/fd.log</string>
<key>StandardErrorPath</key><string>${root}/fd.log</string>
</dict></plist>`);
JS
  else
    node - "$NODE" "$ROOT" <<'JS'
const [node, root] = process.argv.slice(2).map(s => s.replaceAll('%','%%').replaceAll('$','$$$$'));
console.log(`[Unit]
Description=Free DuckDuck local router
[Service]
ExecStart=${JSON.stringify(node)} ${JSON.stringify(root + '/server.mjs')}
Restart=always
RestartSec=5
UMask=0077
[Install]
WantedBy=default.target`);
JS
  fi
}
start() {
  if [[ $OS == Darwin ]]; then
    launchctl print "gui/$UID/$label" >/dev/null 2>&1 || launchctl bootstrap "gui/$UID" "$unit"
  else
    systemctl --user start "$label"
  fi
}
stop() {
  if [[ $OS == Darwin ]]; then
    if launchctl print "gui/$UID/$label" >/dev/null 2>&1; then launchctl bootout "gui/$UID/$label"; fi
  else
    systemctl --user stop "$label"
  fi
}
case ${1:-status} in
  installed) managed ;;
  start) managed && start ;;
  stop) managed && stop ;;
  install)
    [[ ${FD_PORT:-4191} == 4191 ]] || { echo 'Login service uses port 4191 only.' >&2; exit 1; }
    if [[ $OS == Linux ]]; then systemctl --user show --property=Version >/dev/null; fi
    "$ROOT/duck" down
    mkdir -p "$(dirname "$unit")"
    tmp=$(mktemp "$unit.XXXXXXXX")
    trap 'rm -f "$tmp"' EXIT
    render >"$tmp"
    mv -f "$tmp" "$unit"
    if [[ $OS == Linux ]]; then
      systemctl --user daemon-reload
      systemctl --user enable "$label"
    fi
    "$ROOT/duck" up
    echo "Installed $unit"
    ;;
  uninstall)
    if ! managed; then echo 'Not installed.'; exit; fi
    stop
    if [[ $OS == Linux ]]; then systemctl --user disable "$label"; fi
    rm "$unit"
    if [[ $OS == Linux ]]; then systemctl --user daemon-reload; fi
    echo 'Uninstalled.'
    ;;
  status)
    if ! managed; then echo 'Not installed.'; exit; fi
    if [[ $OS == Darwin ]]; then launchctl print "gui/$UID/$label"; else systemctl --user --no-pager status "$label"; fi
    ;;
  *) echo 'Usage: duck agent install|uninstall|status' >&2; exit 2 ;;
esac
