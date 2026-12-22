#!/usr/bin/env bash
# Scan files for private data that must not reach this public repo (see docs/privacy.md).
# Usage: scripts/privacy-check.sh [file...]   (default: all tracked files)
# Allow a deliberate match by adding "privacy-check: allow" on the same line.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

if [ "$#" -gt 0 ]; then
  files=("$@")
else
  files=()
  while IFS= read -r f; do files+=("$f"); done < <(git ls-files)
fi

status=0
for f in "${files[@]}"; do
  [ -f "$f" ] || continue
  case "$f" in
    scripts/privacy-check.sh) continue ;;
  esac

  # Photos and videos: no location, no camera serial numbers. (The site re-encodes photos and the
  # Worker blanks video locations, so this only trips on files added by hand.)
  case "$(printf '%s' "$f" | tr '[:upper:]' '[:lower:]')" in
    *.jpg|*.jpeg|*.heic|*.png|*.tif|*.tiff|*.mov|*.mp4|*.m4v|*.webm)
      if command -v exiftool >/dev/null 2>&1; then
        bad="$(exiftool -q -q -n -s -a '-gps*' '-location*' '-*serialnumber*' "$f" | awk -F': ' '$2 !~ /^ *$/ { split($1, a, " "); print a[1] }' | sort -u | paste -sd, -)"
        if [ -n "$bad" ]; then
          echo "$f: has location or serial-number metadata ($bad)"
          status=1
        fi
      else
        echo "$f: warning: exiftool not installed; media metadata not checked" >&2
      fi
      continue ;;
  esac

  # Skip other binary files.
  if ! grep -Iq . "$f" 2>/dev/null; then continue; fi

  perl -ne '
    next if /privacy-check: allow/;
    my @hits;
    push @hits, "coordinate"      if /\b(lat|latitude|lon|lng|long|longitude)\b["\x27]?\s*[:=]\s*["\x27]?[-+]?\d{1,3}\.\d{3,}/i;
    push @hits, "local path"      if m{/Users/[^/\s]+/|/Volumes/[^/\s]+/};
    push @hits, "private IP"      if /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/;
    push @hits, "personal email"  if /[A-Za-z0-9._%+-]+@(?:gmail|googlemail|icloud|me|mac|yahoo|outlook|hotmail|aol|comcast)\.(?:com|net)\b/i;
    push @hits, "phone number"    if /(?<![\d.])\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}(?!\d)/;
    push @hits, "token"           if /\b(ghp_|github_pat_|gho_)[A-Za-z0-9_]{20,}/;
    if (@hits) { print "$ARGV:$.: ", join(", ", @hits), "\n"; $found = 1 }
    END { exit($found ? 1 : 0) }
  ' "$f" || status=1
done

if [ "$status" -ne 0 ]; then
  echo
  echo "privacy-check: possible private data found (see docs/privacy.md)."
  echo "If a match is intentional, add 'privacy-check: allow' on that line."
fi
exit "$status"
