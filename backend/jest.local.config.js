const unit = require('./jest.unit.config.js');

/** Local fast checks exclude browser and PostgreSQL specs so no Chrome or Docker is required. */
module.exports = {
  ...unit,
  testPathIgnorePatterns: [...unit.testPathIgnorePatterns, '/src/.*\\.browser\\.spec\\.ts$'],
};
