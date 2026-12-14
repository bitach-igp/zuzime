'use strict';
/* global module */
// Placeholder (T-1547). The vulnerable copy of cross-spawn that Next vendors here was removed from the standalone
// output at build time (T-1542, T-1547). Next requires this path while it starts (next/dist/lib/helpers/install.js),
// so the path must resolve; only Next's CLI commands (`next upgrade`, `next info`, ...) ever call it, and the
// server never does. If anything calls it, fail loudly instead of running without it.
function removed() {
  throw new Error(
    'zuz-removed-cross-spawn: next/dist/compiled/cross-spawn was removed from this image (T-1547). ' +
      'Next CLI commands that spawn processes are not available in the runtime image.',
  );
}
removed.sync = removed;
module.exports = removed;
