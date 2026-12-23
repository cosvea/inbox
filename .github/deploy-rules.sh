#!/usr/bin/env bash
# Firestore 규칙 게시: 문법 검사 → 게시 → 다시 읽어서 확인. 문법이 틀리면 지금 규칙은 그대로 남아요.
set -euo pipefail
FILE="$1"; API="${API:-https://firebaserules.googleapis.com/v1}"
REL="projects/$PROJECT/releases/cloud.firestore"
OUT="$(mktemp)"; SUM="${GITHUB_STEP_SUMMARY:-/dev/null}"
say() { echo "$1"; echo "$1" >> "$SUM"; }
call() { # 방법 주소 [내용] → 응답은 $OUT, 실패하면 이유를 보여 주고 멈춤
  local a=(-sS -o "$OUT" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')
  [ $# -ge 3 ] && a+=(--data-binary @"$3")
  local code; code="$(curl "${a[@]}" "$API/$2")"
  if [ "${code:0:1}" != 2 ]; then say "❌ 실패 ($1, HTTP $code): $(jq -r '.error.message // .' "$OUT" 2>/dev/null || cat "$OUT")"; exit 1; fi
}
[ "$(wc -c < "$FILE")" -gt 500 ] || { say "❌ 규칙 파일이 비었거나 너무 짧아요"; exit 1; }

call GET "$REL"; OLD="$(jq -r .rulesetName "$OUT")"
call GET "$OLD"; jq -j '.source.files[0].content' "$OUT" > /tmp/live.rules
if diff -q <(tr -d '\r' < /tmp/live.rules) "$FILE" > /dev/null; then say "✅ 이미 같은 규칙이 게시돼 있어요"; exit 0; fi

jq -n --rawfile c "$FILE" '{source:{files:[{name:"firestore.rules",content:$c}]}}' > /tmp/new.json
call POST "projects/$PROJECT/rulesets" /tmp/new.json; NEW="$(jq -r .name "$OUT")"
jq -n --arg n "$REL" --arg r "$NEW" '{release:{name:$n,rulesetName:$r}}' > /tmp/rel.json
call PATCH "$REL" /tmp/rel.json
call GET "$REL"; [ "$(jq -r .rulesetName "$OUT")" = "$NEW" ] || { say "❌ 게시했는데 확인이 안 돼요"; exit 1; }
say "✅ 새 규칙을 게시했어요 (이전 규칙: $OLD)"
