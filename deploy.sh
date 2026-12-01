#!/usr/bin/env bash
# Despliega Invertario en SRVMANU03 (Docker, detrás del túnel de Cloudflare) → https://invertario.malonso.dev
#   ./deploy.sh
# El servidor tiene un clon del repo: se despliega lo que hay en GitHub (main), no la copia local.
# Así nunca viajan ficheros fuera de git (CSV personales, capturas…).
set -euo pipefail
cd "$(dirname "$0")"

SERVER="debian@192.168.3.97"
REMOTE_DIR="/opt/invertario"
REPO="https://github.com/gallegomanuel8/Invertario.git"

git fetch -q origin main
if [[ -n "$(git status --porcelain --untracked-files=no)" || "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]]; then
	echo "Aviso: tu copia local no coincide con origin/main; se despliega origin/main ($(git log -1 --format='%h %s' origin/main))."
fi

echo "==> Desplegando en $SERVER:$REMOTE_DIR"
ssh "$SERVER" REPO="$REPO" REMOTE_DIR="$REMOTE_DIR" bash -s <<'REMOTE'
	set -euo pipefail
	if [[ ! -d "$REMOTE_DIR/.git" ]]; then
		sudo install -d -o "$(id -u)" -g "$(id -g)" "$REMOTE_DIR"
		git clone -q "$REPO" "$REMOTE_DIR"
	fi
	cd "$REMOTE_DIR"
	git fetch -q origin main && git reset -q --hard origin/main
	# Temporizador de actualización diaria (idempotente)
	for unit in invertario-update.service invertario-update.timer; do
		if ! cmp -s "deploy/$unit" "/etc/systemd/system/$unit"; then
			sudo install -m 644 "deploy/$unit" "/etc/systemd/system/$unit"
			changed=1
		fi
	done
	if [[ -n "${changed:-}" ]]; then sudo systemctl daemon-reload; fi
	sudo systemctl enable --now invertario-update.timer >/dev/null
	deploy/update.sh --force
REMOTE

echo "==> https://invertario.malonso.dev"
