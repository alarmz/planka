#!/usr/bin/env bash
# Print deterministic counts + attachment hashes for a stack (used by B0-002/B0-005 assertions).
set -euo pipefail
stack="${1:?stack}"
PGIMG='postgres:16@sha256:1beaa3084eee2676f20a9cd9928f0bf2c5bf674f8e49f81017912183d377c61c'
docker exec "$stack-postgres-1" psql -U postgres -d planka -Atc "
select 'count.project',count(*)::text from project union all
select 'count.board',count(*)::text from board union all
select 'count.list',count(*)::text from list union all
select 'count.card',count(*)::text from card union all
select 'count.attachment',count(*)::text from attachment union all
select 'count.comment',count(*)::text from comment union all
select 'count.user_account',count(*)::text from user_account union all
select 'count.board_membership',count(*)::text from board_membership union all
select 'digest.cards',md5(coalesce(string_agg(id::text||':'||list_id::text||':'||name, ',' order by id),'')) from card" | tr '|' ' '
docker volume inspect "${stack}_planka-data" >/dev/null  # fail instead of silently creating an empty volume
files="$(docker run --rm -v "${stack}_planka-data:/d:ro" "$PGIMG" sh -c 'cd /d && find . -type f -print0 | sort -z | xargs -0 -r sha256sum')"
echo "count.files $(printf '%s' "$files" | grep -c . || true)"
printf '%s\n' "$files" | sha256sum | awk '{print "digest.files", $1}'
