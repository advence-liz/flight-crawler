const { existsSync } = require('node:fs');
const { resolve } = require('node:path');
const cacheDirectory = resolve(__dirname, '../.local/browsers');

module.exports = existsSync(cacheDirectory) ? { cacheDirectory } : {};
