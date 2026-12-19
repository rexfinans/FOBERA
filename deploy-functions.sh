#!/usr/bin/env bash
set -euo pipefail
if [ ! -f firebase.json ]; then
  echo "firebase.json bulunamadı. firebase.json.example dosyasını mevcut ayarlarınıza göre firebase.json olarak birleştirin."
  exit 1
fi
if [ ! -f functions/.env ]; then
  echo "functions/.env bulunamadı. functions/.env.example dosyasını .env olarak kopyalayıp ADMIN_EMAILS değerini düzenleyin."
  exit 1
fi
(cd functions && npm install)
firebase deploy --only functions
echo "Functions yayınlandı. Hosting dosyalarını public/ klasörünüze birleştirin; mevcut Firestore kurallarınıza gateway snippet'ini ekleyip firestore:rules yayınlayın."
