// The files expo-router takes for screens (metro.config.js puts this in place of its own `_ctx`): what it takes by default, without the
// `*.model.ts` files that sit beside their screens. A model is not a screen, so it gets no route and no link can open it.
/* global require */
export const ctx = require.context(
  process.env.EXPO_ROUTER_APP_ROOT,
  true,
  /^(?:\.\/)(?!(?:(?:(?:.*\+api)|(?:\+html)|(?:\+middleware)))\.[tj]sx?$)(?!.*\.model\.[tj]sx?$).*\.[tj]sx?$/,
  process.env.EXPO_ROUTER_IMPORT_MODE,
);
