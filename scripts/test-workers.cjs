const os = require('node:os');

function cpuCount() {
  return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
}

function resolveWorkers(value, { cap, envName, cpus = cpuCount() } = {}) {
  if (value !== undefined) {
    if (!/^[1-9][0-9]*$/.test(String(value))) throw new Error(`${envName} must be a positive integer`);
    return Number(value);
  }
  return Math.max(1, Math.min(cap, cpus - 1));
}

function unitWorkers(env = process.env, options = {}) {
  return resolveWorkers(env.FLIGHT_UNIT_WORKERS, { cap: 4, envName: 'FLIGHT_UNIT_WORKERS', ...options });
}

function e2eWorkers(env = process.env, options = {}) {
  return resolveWorkers(env.FLIGHT_E2E_WORKERS, { cap: 3, envName: 'FLIGHT_E2E_WORKERS', ...options });
}

module.exports = { resolveWorkers, unitWorkers, e2eWorkers };
