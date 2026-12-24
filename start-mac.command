#!/bin/bash
cd "$(dirname "$0")"

echo "===================================================="
echo "  📦 KHOI DONG PACKING VIDEO STATION (macOS)"
echo "===================================================="

if ! command -v node &> /dev/null; then
  echo "❌ Chua cai dat Node.js (can ban Node 22.5+)."
  echo "👉 Chay lenh sau trong Terminal: brew install node ffmpeg"
  read -p "Nhan Enter de dong..."
  exit 1
fi

if ! command -v ffmpeg &> /dev/null; then
  echo "⚠️ Chua tim thay FFmpeg (can de cat clip .mp4)."
  echo "👉 Khuyen nghi cai bang Homebrew: brew install ffmpeg"
fi

if [ ! -d "node_modules" ]; then
  echo "⏳ Dang cai dat thu vien lan dau..."
  npm install
fi

(sleep 2 && open "http://localhost:3456") &
npm start
