#!/usr/bin/env bash
# Выкатка hl-paper-scanner на Oracle. Без аргументов — полный цикл.
#   ./deploy.sh          проверка → pull → build → up → логи
#   ./deploy.sh --check  только логи прода, ничего не трогает
set -euo pipefail

REMOTE="ssh oracle"
APP="cd ~/hl-paper-scanner &&"

logs() {
  echo "── последние строки ──"
  $REMOTE "docker logs --tail 12 hl-paper-scanner 2>&1"
  echo "── ошибки за 300 строк ──"
  # Фильтр узкий намеренно: WARN тут штатный шум, а не повод отменять выкатку.
  local recent
  recent=$($REMOTE "docker logs --tail 300 hl-paper-scanner 2>&1")
  grep -iE "ERROR|crash|refus|EACCES|SQLITE" <<<"$recent" || echo "чисто"
}

running() {
  $REMOTE "docker inspect -f '{{.State.Status}} {{.RestartCount}}' hl-paper-scanner"
}

if [[ "${1:-}" == "--check" ]]; then logs; exit 0; fi

echo "── локальный verify ──"
npm run -s verify >/dev/null || { echo "❌ verify красный — выкатка отменена"; exit 1; }

if [[ -n "$(git status --porcelain)" ]]; then
  echo "❌ есть незакоммиченное: прод тянет из git, локальная папка не в счёт"
  git status --short
  exit 1
fi
git push -q origin main

echo "── pull ──"; $REMOTE "$APP git pull -q origin main && git log --oneline -1"
# Реестр гипотез живёт в приватном hl-lab, git pull его не приносит. Сбой не
# валит выкатку: бот от реестра не зависит, страдает только витрина Lab.
echo "── лаба ──"; $REMOTE "$APP node scripts/lab.mjs pull" || echo "⚠️ реестр лабы не обновлён — Lab покажет старые данные"
# Все сервисы, не только бот: у каждого свой образ, и несобранный сборщик живёт на старом коде.
# --remove-orphans снимает контейнеры сервисов, убранных из compose.
echo "── build ──"; $REMOTE "$APP docker compose build -q"
echo "── up ──";    $REMOTE "$APP docker compose up -d --remove-orphans"

before=$(running)
sleep 25
logs
after=$(running)
echo "── контейнер: $after ──"
[[ "$after" == running* && "$after" == "$before" ]] || { echo "❌ контейнер не поднялся или перезапускается"; exit 1; }
