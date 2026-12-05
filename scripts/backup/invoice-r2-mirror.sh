#!/usr/bin/env bash
# Copies every invoice portal object the backup doesn't hold yet from the
# private invoice bucket to rgss-backups under invoice/r2/: issued invoice and
# credit note records, original PDFs, finance evidence. pdf-cache/ is left
# out: those PDFs are regenerated from the records. Objects are only ever
# added: a key that disappears from the source stays in the backup, and an
# existing copy is never overwritten. Each record whose key names its SHA-256
# is checked against its bytes before it is stored.
#
# Env: INVOICE_R2_ACCOUNT_ID, INVOICE_R2_BUCKET, R2_INVOICE_READ_ACCESS_KEY_ID,
# R2_INVOICE_READ_SECRET_ACCESS_KEY (read-only, this bucket),
# R2_BACKUP_BUCKET, R2_BACKUP_ENDPOINT and the backup write keys in
# AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (from verify-r2-backup-access.sh).
# Writes a summary to MIRROR_SUMMARY.
set -euo pipefail
# sort and comm must agree on the order.
export LC_ALL=C

: "${INVOICE_R2_BUCKET:?}" "${R2_BACKUP_BUCKET:?}" "${R2_BACKUP_ENDPOINT:?}" "${MIRROR_SUMMARY:?}"
if [[ ! "${INVOICE_R2_ACCOUNT_ID:-}" =~ ^[a-f0-9]{32}$ ]]; then
  echo '::error title=Invalid invoice account::Set INVOICE_R2_ACCOUNT_ID to the 32-character Cloudflare account ID.' >&2
  exit 1
fi
if [[ -z "${R2_INVOICE_READ_ACCESS_KEY_ID:-}" || -z "${R2_INVOICE_READ_SECRET_ACCESS_KEY:-}" ]]; then
  echo '::error title=Missing invoice read keys::Configure a read-only R2 key for the invoice bucket.' >&2
  exit 1
fi
source_endpoint="https://${INVOICE_R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
prefix='invoice/r2/'
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

read_source() {
  AWS_ACCESS_KEY_ID="$R2_INVOICE_READ_ACCESS_KEY_ID" \
    AWS_SECRET_ACCESS_KEY="$R2_INVOICE_READ_SECRET_ACCESS_KEY" \
    AWS_DEFAULT_REGION=auto aws "$@" --endpoint-url "$source_endpoint"
}
write_backup() { AWS_DEFAULT_REGION=auto aws "$@" --endpoint-url "$R2_BACKUP_ENDPOINT"; }

# key<TAB>size for each object, one per line.
read_source s3api list-objects-v2 --bucket "$INVOICE_R2_BUCKET" \
  --query 'Contents[].[Key,Size]' --output text |
  { grep -v '^None$' || true; } | { grep -v '^pdf-cache/' || true; } | sort >"$work/source.tsv"
write_backup s3api list-objects-v2 --bucket "$R2_BACKUP_BUCKET" --prefix "$prefix" \
  --query 'Contents[].[Key,Size]' --output text |
  { grep -v '^None$' || true; } | sed "s#^${prefix}##" | sort >"$work/backup.tsv"

cut -f1 "$work/backup.tsv" >"$work/backup.keys"
copied=0
bytes=0
mismatched=0
while IFS=$'\t' read -r key size; do
  [[ -n "$key" ]] || continue
  if grep -qxF -- "$key" "$work/backup.keys"; then
    # Present but with another size: never overwritten, reported instead.
    mismatched=$((mismatched + 1))
    echo "::warning title=Backup copy differs::$key is in the backup with another size; it was kept as it is."
    continue
  fi
  file="$work/object"
  read_source s3 cp "s3://$INVOICE_R2_BUCKET/$key" "$file" --only-show-errors
  if [[ "$(stat -c %s "$file")" != "$size" ]]; then
    echo "::error title=Short download::$key: expected $size bytes." >&2
    exit 1
  fi
  if [[ "$key" =~ ^records/[^/]+/([0-9a-f]{64})\.json$ ]]; then
    if [[ "$(sha256sum "$file" | cut -d' ' -f1)" != "${BASH_REMATCH[1]}" ]]; then
      echo "::error title=Record checksum::$key doesn't match the SHA-256 its key names." >&2
      exit 1
    fi
  fi
  write_backup s3 cp "$file" "s3://$R2_BACKUP_BUCKET/$prefix$key" --only-show-errors
  stored="$(write_backup s3api head-object --bucket "$R2_BACKUP_BUCKET" --key "$prefix$key" \
    --query ContentLength --output text)"
  if [[ "$stored" != "$size" ]]; then
    echo "::error title=Backup write::$key was stored with $stored bytes, not $size." >&2
    exit 1
  fi
  copied=$((copied + 1))
  bytes=$((bytes + size))
done < <(comm -23 "$work/source.tsv" "$work/backup.tsv")

total="$(wc -l <"$work/source.tsv" | tr -d ' ')"
printf '{"sourceObjects":%d,"copied":%d,"copiedBytes":%d,"keptDifferent":%d}\n' \
  "$total" "$copied" "$bytes" "$mismatched" >"$MIRROR_SUMMARY"
echo "Mirrored $copied of $total invoice objects ($bytes bytes); $mismatched kept as they were."
