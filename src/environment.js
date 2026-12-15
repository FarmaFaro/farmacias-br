// The deployment this process serves, from one setting: FARMAFARO_ENVIRONMENT.
// Everything that differs between deployments (the address sign-in tokens must
// name, the Sentry environment, the simulated distance provider) derives from
// it here. Unset means production.
export const PRODUCTION = 'production';
export const STAGING = 'staging';

const resourceAddresses = {
  [PRODUCTION]: 'https://mcp.farmafaro.com/mcp',
  [STAGING]: 'https://mcp-staging.farmafaro.com/mcp',
};

export function deploymentEnvironment(env = process.env) {
  const name = env.FARMAFARO_ENVIRONMENT || PRODUCTION;
  if (!Object.hasOwn(resourceAddresses, name)) {
    throw new Error('FARMAFARO_ENVIRONMENT must be ' + Object.keys(resourceAddresses).join(' or '));
  }
  return name;
}

// The address hosted mode protects. The WorkOS environment of the same name
// lists it as its resource indicator.
export function resourceAddress(environment = deploymentEnvironment()) {
  deploymentEnvironment({FARMAFARO_ENVIRONMENT: environment});
  return new URL(resourceAddresses[environment]);
}
