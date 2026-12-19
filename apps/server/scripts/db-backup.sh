#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

if [[ -z ${BACKUP_DIR:-} ]]; then
  echo 'Set BACKUP_DIR before running db:backup.' >&2
  exit 1
fi
keep=${BACKUP_KEEP:-7}
if [[ ! $keep =~ ^[1-9][0-9]{0,4}$ ]]; then
  echo 'BACKUP_KEEP must be an integer from 1 to 99999.' >&2
  exit 1
fi

mkdir -p -- "$BACKUP_DIR"
backup_dir=$(cd -- "$BACKUP_DIR" && pwd -P)
temporary=$(mktemp "$backup_dir/.telegram-booking.XXXXXXXX")
trap 'rm -f -- "$temporary"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ! docker compose exec -T db sh -ec '
  export PGPASSWORD="$POSTGRES_PASSWORD"
  exec pg_dump --no-password --format=custom --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"
' > "$temporary" 2>/dev/null || [[ ! -s $temporary ]]; then
  echo 'Backup failed. Check the Compose database and PostgreSQL permissions.' >&2
  exit 1
fi

stamp=$(node -p "new Date().toISOString().replace(/[-:.]/g, '')")
suffix=${temporary##*.}
name="telegram-booking-$stamp-$suffix.dump"
chmod 600 "$temporary"
ln -- "$temporary" "$backup_dir/$name"

# The C locale sorts the timestamped basenames oldest first. Leave unrelated files alone.
backups=()
for path in "$backup_dir"/telegram-booking-*.dump; do
  [[ -f $path && ! -L $path && ${path##*/} =~ ^telegram-booking-[0-9]{8}T[0-9]{9}Z-[A-Za-z0-9]{8}\.dump$ ]] || continue
  backups+=("$path")
done
for ((index = 0; index < ${#backups[@]} - keep; index++)); do
  rm -f -- "${backups[index]}"
done
printf 'Created backup %s\n' "$name"
