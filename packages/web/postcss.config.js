export default {
  plugins: {
    tailwindcss: {},
    // Chrome-only for the app (see vite.config.ts); the demo keeps the
    // default browser list because visitors bring any browser.
    autoprefixer:
      process.env.VITE_DEMO === '1' ? {} : { overrideBrowserslist: ['last 2 Chrome versions'] },
  },
};
