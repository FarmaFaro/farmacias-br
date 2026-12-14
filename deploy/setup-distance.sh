#!/usr/bin/env bash
# One-time setup on the FarmaFaro droplet for driving distances, the
# loopback staging service and deploys by farmafaro-deploy. Run as root with
# the commit that contains this file:
#   bash setup-distance.sh <40-character commit>
# Production keeps running unchanged: distances stay off until
# /etc/farmafaro-distance/production.env names a provider.
set -euo pipefail

sha=${1:-}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "usage: bash setup-distance.sh <40-character commit>" >&2; exit 2; }
[[ $(id -u) == 0 ]] || { echo "run as root" >&2; exit 2; }
id farmafaro > /dev/null
id farmafaro-deploy > /dev/null
[[ -f /etc/farmafaro/hosted-staging.env ]] || { echo "missing /etc/farmafaro/hosted-staging.env with the staging Google key" >&2; exit 2; }

source_url=https://raw.githubusercontent.com/FarmaFaro/farmacias-br/$sha/deploy
files=(farmafaro-build farmafaro-release farmafaro-staging-sync farmafaro-mcp-staging.service
  farmafaro-staging-sync.service farmafaro-staging-sync.timer farmafaro-mcp-distance.conf)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
for file in "${files[@]}"; do
  curl -fsSL --retry 3 "$source_url/$file" -o "$tmp/$file"
  [[ -s $tmp/$file ]] || { echo "empty download: $file" >&2; exit 1; }
done

install -m 0755 -o root -g root "$tmp/farmafaro-build" /usr/local/bin/farmafaro-build
install -m 0755 -o root -g root "$tmp/farmafaro-staging-sync" /usr/local/bin/farmafaro-staging-sync
install -m 0755 -o root -g root "$tmp/farmafaro-release" /usr/local/sbin/farmafaro-release
install -m 0644 -o root -g root "$tmp/farmafaro-mcp-staging.service" "$tmp/farmafaro-staging-sync.service" \
  "$tmp/farmafaro-staging-sync.timer" /etc/systemd/system/
install -d -m 0755 /etc/systemd/system/farmafaro-mcp.service.d
install -m 0644 -o root -g root "$tmp/farmafaro-mcp-distance.conf" /etc/systemd/system/farmafaro-mcp.service.d/distance.conf

# Non-secret distance settings that farmafaro-deploy may edit. Keys stay in /etc/farmafaro.
install -d -m 0775 -o root -g farmafaro-deploy /etc/farmafaro-distance
if [[ ! -e /etc/farmafaro-distance/production.env ]]; then
  printf '%s\n' '# Driving distance stays off until a provider is listed, e.g. DISTANCE_PROVIDERS=google' 'DISTANCE_PROVIDERS=' \
    > /etc/farmafaro-distance/production.env
fi
if [[ ! -e /etc/farmafaro-distance/staging.env ]]; then
  # Staging and production share one Google billing account. These limits plus
  # production's defaults stay below the free monthly amounts.
  printf '%s\n' 'DISTANCE_PROVIDERS=google' 'DISTANCE_GOOGLE_MATRIX_PER_DAY=40' 'DISTANCE_GOOGLE_MATRIX_PER_MONTH=400' \
    'DISTANCE_GOOGLE_GEOCODE_PER_DAY=10' 'DISTANCE_GOOGLE_GEOCODE_PER_MONTH=100' \
    '# --http (no sign-in, loopback) or --hosted (WorkOS sign-in, needs FARMAFARO_AUTHKIT_ISSUER)' 'FARMAFARO_STAGING_MODE=--http' \
    > /etc/farmafaro-distance/staging.env
fi
chown root:farmafaro-deploy /etc/farmafaro-distance/production.env /etc/farmafaro-distance/staging.env
chmod 0664 /etc/farmafaro-distance/production.env /etc/farmafaro-distance/staging.env

# Staging state lives apart from production's.
install -d -m 0700 -o farmafaro -g farmafaro /var/lib/farmafaro-staging
[[ -e /opt/farmafaro/staging ]] || ln -s "$(readlink -f /opt/farmafaro/current)" /opt/farmafaro/staging

install -d -m 0755 -o farmafaro-deploy -g farmafaro-deploy /home/farmafaro-deploy/builds
cat > /etc/sudoers.d/farmafaro-deploy.new <<'SUDOERS'
farmafaro-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart farmafaro-mcp.service, /usr/bin/systemctl restart farmafaro-panvel.service, /usr/bin/systemctl restart farmafaro-mcp-staging.service, /usr/local/sbin/farmafaro-release
SUDOERS
chmod 0440 /etc/sudoers.d/farmafaro-deploy.new
visudo -cf /etc/sudoers.d/farmafaro-deploy.new
mv -f /etc/sudoers.d/farmafaro-deploy.new /etc/sudoers.d/farmafaro-deploy

systemctl daemon-reload
systemctl enable --now farmafaro-mcp-staging.service farmafaro-staging-sync.timer
systemctl is-active farmafaro-mcp-staging.service farmafaro-staging-sync.timer
echo "Setup complete. Production is unchanged."
