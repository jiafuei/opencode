#! /bin/bash
# Usage: ./build-and-cp.sh [--skip-web-ui]

if [ -z "$OPENCODE_VERSION" ]; then
  OPENCODE_VERSION=$(bun -p "require('./packages/cli/package.json').version")
  echo "OPENCODE_VERSION var not set, defaulting to $OPENCODE_VERSION"
fi

TARGET=$(bun -p "process.platform + '-' + process.arch")

if [ "$1" != "--skip-web-ui" ]; then
  (cd packages/desktop && pwsh scripts/web.ps1 -NoServe) || exit 1
fi

bun install --filter opencode --filter @opencode/cli --filter @opencode/app && \
cd packages/cli && \
 OPENCODE_VERSION=$OPENCODE_VERSION bun script/build.ts --single --skip-install "$@" && \
 cp dist/cli-$TARGET/bin/opencode $HOME/.opencode/bin/opencode && \
 echo "Built and copied opencode to $HOME/.opencode/bin"
