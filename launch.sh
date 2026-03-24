#!/bin/bash
# Ayame Launcher — install & run

echo "🌸 Setting up Ayame Launcher..."

cd "$(dirname "$0")"

if ! command -v npm &> /dev/null; then
  echo "❌ npm not found. Install Node.js first."
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "📦 Installing dependencies..."
  npm install
fi

echo "✅ Launching Ayame Launcher..."
./node_modules/.bin/electron . --no-sandbox