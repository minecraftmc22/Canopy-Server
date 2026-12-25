#!/usr/bin/env bash
# 构建 Canopy-Server 的 .deb（Ubuntu/Debian, amd64）。
# 用法：先把 Node 22 Linux x64 解压到 runtime/node（含 bin/node），再运行：
#   packaging/linux/build-deb.sh 1.0.0
# 产物：dist/canopy-server_<version>_amd64.deb
set -euo pipefail

VERSION="${1:?usage: build-deb.sh <version>}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

if [ ! -x "runtime/node/bin/node" ]; then
    echo "[canopy] 缺少 runtime/node/bin/node（先把 Node 22 Linux x64 解压到 runtime/node）" >&2
    exit 1
fi

STAGE="dist/deb/canopy-server_${VERSION}_amd64"
rm -rf "$STAGE"
mkdir -p "$STAGE/DEBIAN" \
    "$STAGE/opt/canopy-server/runtime" \
    "$STAGE/lib/systemd/system" \
    "$STAGE/etc/default" \
    "$STAGE/usr/bin" \
    "$STAGE/usr/share/applications" \
    "$STAGE/usr/share/doc/canopy-server"

cp -r src package.json LICENSE README.md docs scripts "$STAGE/opt/canopy-server/"
cp -r runtime/node "$STAGE/opt/canopy-server/runtime/node"
chmod +x "$STAGE/opt/canopy-server/scripts/start.sh"
cp deploy/canopy-server.service "$STAGE/lib/systemd/system/canopy-server.service"
ln -s /opt/canopy-server/scripts/start.sh "$STAGE/usr/bin/canopy-server"
printf '%s\n' '#!/bin/sh' 'exec xdg-open http://127.0.0.1:8787/admin' > "$STAGE/usr/bin/canopy-server-admin"
chmod 0755 "$STAGE/usr/bin/canopy-server-admin"
cat > "$STAGE/usr/share/applications/canopy-server-admin.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Canopy Server 管理面板
Name[en]=Canopy Server Admin
Comment=Open the Canopy Server admin panel in the browser
Comment[en]=Open the Canopy Server admin panel in the browser
Exec=xdg-open http://127.0.0.1:8787/admin
Terminal=false
Categories=Network;
EOF
cp LICENSE "$STAGE/usr/share/doc/canopy-server/copyright"

cat > "$STAGE/etc/default/canopy-server" <<'EOF'
# Canopy Server 配置（systemd 读取；改完 systemctl restart canopy-server）。
# 管理员用户名（保留名，需用 `node src/server.mjs create-admin <名字>` 或这里指定后首次注册？见 README）
#CANOPY_ADMINS=admin
# 管理面板/管理 API 的 IP 白名单（逗号分隔，支持 IPv4/IPv6 + CIDR，留空=不限制）
#CANOPY_ADMIN_IPS=
# 对外公布的地址（写进 /join 落地页与邀请链接）
#CANOPY_PUBLIC_URL=http://your-domain.example
#CANOPY_PORT=8787
# 反代后面部署时置 1，按 X-Forwarded-For 最右一跳取真实 IP
#CANOPY_TRUST_PROXY=1
EOF

cat > "$STAGE/DEBIAN/control" <<EOF
Package: canopy-server
Version: ${VERSION}
Section: net
Priority: optional
Architecture: amd64
Depends: libc6, libstdc++6, bash
Maintainer: Minecraftmc22 <minecraftmc22@users.noreply.github.com>
Homepage: https://github.com/minecraftmc22/Canopy-Server
License: AGPL-3.0+
Description: Canopy Server for Folia JES Listen Together
 Accounts, friend rooms, shared queue, playback sync and an admin panel
 for the Listen Together feature of the Folia JES mod. Bundles a
 Node.js 22 runtime (MIT); no system Node.js is required.
EOF

cat > "$STAGE/DEBIAN/conffiles" <<'EOF'
/etc/default/canopy-server
EOF

cat > "$STAGE/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if ! getent passwd canopy >/dev/null 2>&1; then
    adduser --system --group --home /var/lib/canopy-server --no-create-home --shell /usr/sbin/nologin canopy >/dev/null 2>&1 || true
fi
install -d -o canopy -g canopy -m 0750 /var/lib/canopy-server
if [ -d /run/systemd/system ]; then
    systemctl daemon-reload >/dev/null 2>&1 || true
    systemctl enable canopy-server >/dev/null 2>&1 || true
    systemctl restart canopy-server >/dev/null 2>&1 || true
fi
echo "Canopy Server installed. Config: /etc/default/canopy-server (data: /var/lib/canopy-server)"
echo "Create the admin account: sudo -u canopy CANOPY_DATA_DIR=/var/lib/canopy-server /opt/canopy-server/runtime/node/bin/node /opt/canopy-server/src/server.mjs create-admin <username>"
exit 0
EOF

cat > "$STAGE/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
if [ "$1" = "remove" ] && [ -d /run/systemd/system ]; then
    systemctl stop canopy-server >/dev/null 2>&1 || true
    systemctl disable canopy-server >/dev/null 2>&1 || true
fi
exit 0
EOF

cat > "$STAGE/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
if [ -d /run/systemd/system ]; then
    systemctl daemon-reload >/dev/null 2>&1 || true
fi
exit 0
EOF

chmod 0755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/prerm" "$STAGE/DEBIAN/postrm"

dpkg-deb --root-owner-group --build "$STAGE" "dist/canopy-server_${VERSION}_amd64.deb"
echo "[canopy] built dist/canopy-server_${VERSION}_amd64.deb"
