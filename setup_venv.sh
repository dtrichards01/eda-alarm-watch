#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
echo "Ready. Run: .venv/bin/python eda_alarm_watch.py"
