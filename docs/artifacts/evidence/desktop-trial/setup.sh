#!/bin/bash
# Prepares a throw-away machine of GitHub for the trial. NEVER run it on a computer that you keep:
# it makes users, a sudo rule and folders. setup.sh <repository> <DSH version>
set -euo pipefail
trap 'echo "setup.sh stopped in line $LINENO"' ERR
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "only on a machine of GitHub" >&2; exit 2; }
repo=$1 version=$2 here=$1/docs/artifacts/evidence/desktop-trial
driver=0.28.0
# Seen in the first run, equal to what GitHub lists for the file. Every run must match.
sha=120cd7f40340c5e012422aca393932767e228c224dd8b9df2124ca29c5e48226

sudo apt-get update -q > /dev/null
sudo DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends xvfb dbus-x11 at-spi2-core openbox \
  python3-gi python3-gi-cairo gir1.2-gtk-3.0 libxi6 libxtst6 gsettings-desktop-schemas podman uidmap > /dev/null

echo "== Cua Driver $driver"
name=cua-driver-rs-$driver-linux-x86_64-binary.tar.gz tag=cua-driver-rs-v$driver
curl -fsSL --retry 2 -o "$RUNNER_TEMP/$name" "https://github.com/trycua/cua/releases/download/$tag/$name"
got=$(sha256sum "$RUNNER_TEMP/$name" | cut -d' ' -f1)
listed=$(gh api "repos/trycua/cua/releases/tags/$tag" --jq ".assets[]|select(.name==\"$name\")|.digest" || true)
echo "NOTE | setup | driver $name | sha256 $got; GitHub lists ${listed:-nothing}"
gh attestation verify "$RUNNER_TEMP/$name" --repo trycua/cua > "$RUNNER_TEMP/attest.txt" 2>&1 && echo "NOTE | setup | proof of origin | verified" || echo "NOTE | setup | proof of origin | none: $(tail -1 "$RUNNER_TEMP/attest.txt" | cut -c1-200)"
[ "sha256:$got" = "$listed" ]
[ "$got" = "$sha" ]

sudo mkdir -p /opt/trial/bin
mkdir "$RUNNER_TEMP/driver" && tar -xzf "$RUNNER_TEMP/$name" -C "$RUNNER_TEMP/driver"
sudo install -m 755 "$RUNNER_TEMP/driver/cua-driver" /opt/trial/bin/cua-driver
sudo cp -r "$here/app" "$here/electron" "$here/desk-session.sh" "$here/desk-box.sh" /opt/trial/
sudo mkdir -p /opt/trial/repo/docs/artifacts/evidence /opt/trial/repo/plugins
sudo cp -r "$here" /opt/trial/repo/docs/artifacts/evidence/
sudo cp -r "$repo/plugins/dsh-artifacts" /opt/trial/repo/plugins/
sudo chown -R root:root /opt/trial && sudo chmod -R go-w,a+rX /opt/trial

# As Ubuntu does for its own browsers: this one program may make user namespaces, which Chromium's sandbox needs.
sudo tee /etc/apparmor.d/trial-electron > /dev/null <<'P'
abi <abi/4.0>,
include <tunables/global>
profile trial-electron /opt/trial/electron/node_modules/electron/dist/electron flags=(unconfined) {
  userns,
}
P
sudo apparmor_parser -r /etc/apparmor.d/trial-electron

sudo useradd -m desk && sudo useradd -m dshuser && sudo chmod 700 /home/dshuser /home/desk
sudo install -m 755 "$here/desk-enter.sh" /usr/local/sbin/desk-enter
echo 'dshuser ALL=(root) NOPASSWD: /usr/local/sbin/desk-enter ""' | sudo tee /etc/sudoers.d/desk > /dev/null
sudo chmod 440 /etc/sudoers.d/desk && sudo visudo -cqf /etc/sudoers.d/desk
sudo install -d -o desk -g desk -m 755 /srv/desk-out
sudo install -d -o dshuser -g dshuser -m 777 /srv/box-out
# With podman 4.9's overlay and this kernel, "cp -p" fails inside a build. Plain copies work.
sudo -u dshuser mkdir -p /home/dshuser/.config/containers
echo '[storage]
driver = "vfs"' | sudo -u dshuser tee /home/dshuser/.config/containers/storage.conf > /dev/null
sudo loginctl enable-linger dshuser; sleep 2

echo "NOTE | setup | system | $(. /etc/os-release; echo "$PRETTY_NAME"), kernel $(uname -r), podman $(podman --version | cut -d' ' -f3), $(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo -) = limit on user namespaces"
echo "NOTE | setup | DSH | $version"
