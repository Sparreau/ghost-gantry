#!/bin/bash
# Quick look's Klipper container: batch mode on /job/job.gcode, with everything left in /tmp, where
# `simd quicklook` in the other container reads it while it's being written.
# Usage: run.sh <main dictionary> [NAME=dictionary ...]
# In the app, inside.py runs this without a container of its own, and says where things are.
set -uo pipefail
job=${DW_JOB:-/job/job.gcode} tmp=${DW_TMP:-/tmp} batch=$(dirname "$0")/batch.sh
[ -e "$batch" ] || batch=batch.sh
# Klipper drops 4 KB of a file wherever a character isn't ASCII. They're only ever in comments, and
# one `?` for each byte keeps every position in the file the same.
LC_ALL=C tr '\200-\377' '?' < "$job" > "$tmp/copy.gcode" && mv "$tmp/copy.gcode" "$tmp/job.gcode"
"$batch" "$tmp/job.gcode" "$@" > "$tmp/batch.log" 2>&1
echo $? > "$tmp/code" && mv "$tmp/code" "$tmp/batch.done"
