import test from 'node:test';
import assert from 'node:assert/strict';
import {deploymentEnvironment, PRODUCTION, resourceAddress, STAGING} from '../src/environment.js';

test('one setting names the deployment and its address', () => {
  assert.equal(deploymentEnvironment({}), PRODUCTION);
  assert.equal(deploymentEnvironment({FARMAFARO_ENVIRONMENT: ''}), PRODUCTION);
  assert.equal(deploymentEnvironment({FARMAFARO_ENVIRONMENT: 'staging'}), STAGING);
  for (const value of ['Staging', 'development', 'prod', 'toString']) {
    assert.throws(() => deploymentEnvironment({FARMAFARO_ENVIRONMENT: value}), /production or staging/);
  }
  assert.equal(resourceAddress(PRODUCTION).href, 'https://mcp.farmafaro.com/mcp');
  assert.equal(resourceAddress(STAGING).href, 'https://mcp-staging.farmafaro.com/mcp');
  assert.throws(() => resourceAddress('development'));
});
