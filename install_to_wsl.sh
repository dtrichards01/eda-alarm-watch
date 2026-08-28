#!/usr/bin/env bash
set -eu
DEST=/home/clab/eda-alarm-watch
SRC="$(cd "$(dirname "$0")" && pwd)"
rm -rf "$DEST"
mkdir -p "$DEST"
cp -a "$SRC/alarm_watch.mjs" "$SRC/eda_alarm_watch.py" "$SRC/requirements.txt" "$SRC/setup_venv.sh" "$SRC/.env.example" "$SRC/.gitignore" "$DEST/"
cd "$DEST"
python3 -m venv .venv
.venv/bin/pip install -q -r requirements.txt
cat > run.sh <<'EOF'
#!/usr/bin/env bash
cd "$(dirname "$0")"
exec .venv/bin/python eda_alarm_watch.py "$@"
EOF
chmod +x run.sh setup_venv.sh
echo "Installed at $DEST"
ls -la "$DEST"
