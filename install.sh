#!/usr/bin/env bash
# Install btcpc-p2p sidecar — builds release binary and installs systemd service
set -e

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
BINARY_SRC="$REPO_DIR/target/release/btcpc-p2p"
SERVICE_SRC="$REPO_DIR/../btcpc/systemd/btcpc-p2p.service"
BINARY_DST="/usr/local/bin/btcpc-p2p"

# Build release if binary missing or source newer
if [ ! -f "$BINARY_SRC" ]; then
  echo "Building release binary..."
  cargo build --release --manifest-path "$REPO_DIR/Cargo.toml"
fi

echo "Installing binary → $BINARY_DST"
sudo install -m 755 "$BINARY_SRC" "$BINARY_DST"

echo "Installing systemd service"
sudo cp "$SERVICE_SRC" /etc/systemd/system/btcpc-p2p.service
sudo sed -i "s|ExecStart=.*btcpc-p2p|ExecStart=$BINARY_DST|" /etc/systemd/system/btcpc-p2p.service

sudo systemctl daemon-reload
sudo systemctl enable btcpc-p2p.service

echo ""
echo "Done. To start:"
echo "  sudo systemctl start btcpc-p2p"
echo ""
echo "To activate in btcpc, add to .env:"
echo "  BTCPC_USE_RUST_P2P=true"
