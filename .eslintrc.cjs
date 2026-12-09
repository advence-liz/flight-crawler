module.exports = {
  root: true,
  env: { node: true, es2022: true, browser: true },
  extends: ['eslint:recommended'],
  parserOptions: { ecmaVersion: 2022 },
  rules: { 'no-unused-vars': ['error', { caughtErrors: 'none' }] },
};
