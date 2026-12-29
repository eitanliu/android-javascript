#!/usr/bin/env bash
set -euo pipefail

# JitPack 默认镜像的 glibc 早于 2.28，使用与项目版本一致的兼容构建。
tools="$PWD/build/jitpack-tools"
mkdir -p "$tools"

download() {
    curl -fsSL --retry 3 "$1" -o "$tools/$2"
    echo "$3  $tools/$2" | sha256sum -c -
}

download https://files.pythonhosted.org/packages/61/e3/0d24bb452ebc819ab03bbc01b1f4d92863e5c106a93755a4eb38761495da/cmake-4.4.5-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl \
    cmake.whl 85625a9b6d5e88ff99c7eb79123d85570844e77ac076366cf75c609cc0b1b579
download https://files.pythonhosted.org/packages/6e/53/ebfed7b689c338dd8ebeec9c0730c8d56821292f14e2536e5f3ef1a05744/ninja-1.13.2-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl \
    ninja.whl 65a24341b5ac09fcadcc37082660be40a94174e51a937fabf6e2cae26225fa2c
download https://unofficial-builds.nodejs.org/download/release/v24.24.0/node-v24.24.0-linux-x64-glibc-217.tar.xz \
    node.tar.xz 49e08a93c946511a92b25ee77e35b7856089c5c8c654c01f69a59b8b273e4855

unzip -qo "$tools/cmake.whl" 'cmake/data/*' -d "$tools"
unzip -qoj "$tools/ninja.whl" 'ninja-*.data/scripts/ninja' -d "$tools/cmake/data/bin"
mkdir -p "$tools/node"
tar -xJf "$tools/node.tar.xz" -C "$tools/node" --strip-components=1
export PATH="$tools/node/bin:$tools/cmake/data/bin:$PATH"
export JITPACK_NODE="$tools/node/bin/node"
printf '\ncmake.dir=%s\n' "$tools/cmake/data" >> local.properties
./gradlew publishToMavenLocal
