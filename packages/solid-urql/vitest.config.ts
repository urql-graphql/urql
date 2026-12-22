import { mergeConfig } from 'vitest/config';
import baseConfig from '../../vitest.config';

// Solid 2's Vite plugin requires Vite 6+, so tests don't compile JSX and
// instead resolve Solid's browser development builds directly.
export default mergeConfig(baseConfig, {
  resolve: {
    conditions: ['browser', 'development'],
  },
  test: {
    server: {
      deps: {
        inline: [/solid-js/, /@solidjs\//],
      },
    },
  },
});
