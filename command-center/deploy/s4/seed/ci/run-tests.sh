#!/bin/sh
# Runs each tests/*.sh in its own shell; reports and fails on the first failure.
set -u
rc=0
for t in tests/*.sh; do
  [ -e "$t" ] || continue
  if sh "$t"; then echo "PASS $t"; else echo "FAIL $t"; rc=1; fi
done
exit $rc
