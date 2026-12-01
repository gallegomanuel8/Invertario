#!/usr/bin/env bash
# Se ejecuta EN SRVMANU03 (/opt/invertario es un clon del repo de GitHub).
# Trae main y, si hay commits nuevos (p. ej. la sincronización diaria de funds.json), reconstruye el contenedor.
#   deploy/update.sh           solo si hay cambios (lo lanza invertario-update.timer)
#   deploy/update.sh --force   siempre
# Todo va dentro de main(): git puede reescribir este fichero mientras se ejecuta.
main() {
	set -euo pipefail
	cd /opt/invertario
	git fetch -q origin main
	local before after
	before=$(git rev-parse HEAD)
	after=$(git rev-parse origin/main)
	if [[ "${1:-}" != --force && "$before" == "$after" ]] && docker ps -q --filter name=^invertario$ | grep -q .; then
		echo "Sin cambios ($(git log -1 --format='%h %s'))"
		return 0
	fi
	git reset -q --hard origin/main
	echo "==> $(git log -1 --format='%h %s')"
	docker compose -p invertario build --pull
	docker compose -p invertario up -d
	docker image prune -f --filter label=com.docker.compose.project=invertario >/dev/null || true
	docker ps --filter name=^invertario$ --format '  {{.Names}}  {{.Status}}'
}
main "$@"
exit
