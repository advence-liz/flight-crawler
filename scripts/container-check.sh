#!/bin/bash
set -euo pipefail
PG_BIN="$(dirname "$(find /usr/lib/postgresql -name initdb -type f -print -quit)")"
"$PG_BIN/initdb" -D /work/pg -U fixture --auth=trust --encoding=UTF8 > /work/initdb.log
"$PG_BIN/pg_ctl" start -D /work/pg -l /work/postgres.log -o '-p 5432 -h 127.0.0.1 -k /work'
trap '"$PG_BIN/pg_ctl" stop -D /work/pg -m fast' EXIT
"$PG_BIN/createdb" -h 127.0.0.1 -U fixture flight_regression_test
export TEST_TRIP_AI_DATABASE_URL=postgresql://fixture@127.0.0.1:5432/flight_regression_test
npm run bootstrap
npm run test:contracts
npm run doctor
npm run lint
npm run test:startup
npm test
