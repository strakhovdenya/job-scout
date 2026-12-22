#!/bin/sh
# Starts the Firestore Emulator and Emulator UI for a synthetic demo project.
# Set EMULATOR_PERSIST=true to import data on start and export it on graceful shutdown.
set -eu

PROJECT_ID="${GOOGLE_CLOUD_PROJECT:-demo-job-scout}"
case "$PROJECT_ID" in
  demo-*) ;;
  *) echo "Refusing to start: project id must start with demo- (got: $PROJECT_ID)" >&2; exit 1 ;;
esac

DATA_DIR=/home/node/emulator/data
set -- emulators:start --only firestore,ui --project "$PROJECT_ID"
if [ "${EMULATOR_PERSIST:-false}" = "true" ]; then
  EXPORT_DIR="$DATA_DIR"
  if [ "$PROJECT_ID" = "demo-job-scout-first-test" ]; then
    # Firebase publishes exports with a rename. A volume mount point cannot
    # be replaced, so keep the export in a directory on the mounted volume.
    EXPORT_DIR="$DATA_DIR/checkpoint"
    if [ ! -e "$DATA_DIR/firebase-export-metadata.json" ] &&
       [ ! -L "$DATA_DIR/firebase-export-metadata.json" ]; then
      ln -s checkpoint/firebase-export-metadata.json "$DATA_DIR/firebase-export-metadata.json"
    fi
  fi
  if [ -f "$EXPORT_DIR/firebase-export-metadata.json" ]; then
    set -- "$@" --import "$EXPORT_DIR"
  fi
  set -- "$@" --export-on-exit "$EXPORT_DIR"
fi

exec firebase "$@"
