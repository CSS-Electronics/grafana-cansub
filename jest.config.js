// force timezone to UTC to allow tests to work regardless of local timezone
// generally used by snapshots, but can affect specific tests
process.env.TZ = 'UTC';

const { grafanaESModules, nodeModulesToTransform } = require('./.config/jest/utils');

module.exports = {
  // Jest configuration provided by Grafana scaffolding
  ...require('./.config/jest.config'),
  // The @csselectronics packages and their dependencies ship as ES modules.
  // Local Grafana installs under TEMP hold jest mocks of their own.
  modulePathIgnorePatterns: ['<rootDir>/TEMP/'],
  transformIgnorePatterns: [nodeModulesToTransform([...grafanaESModules, '@csselectronics', '@preact', 'js-sdsl'])],
};
