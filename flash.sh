#!/bin/zsh
# Espera a que aparezca el StickS3 por USB y lo flashea
setopt nullglob
cd "$(dirname $0)/firmware"
for i in {1..1200}; do
  ports=(/dev/cu.usbmodem*)
  if (( ${#ports} )); then
    pio run -t upload && exit 0
    exit 1
  fi
  sleep 0.5
done
echo "No apareció el StickS3 por USB"; exit 1
