import { lstatSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import process from 'node:process';

export const WORKER_TOKEN_FILE = '/run/credentials/worker-mcp.token';
export const WORKER_PROBE_FILE = '/run/credentials/probe-worker.header';

// Validate only metadata on the host. The mounted file is opened inside the worker.
export function validateErrorHubCredentialFile(path, header = false) {
  try {
    if (
      typeof path === 'string' &&
      /^\/[A-Za-z0-9._/-]+$/u.test(path) &&
      realpathSync(path) === path
    ) {
      const parent = lstatSync(dirname(path));
      const file = lstatSync(path);
      const uid = process.getuid();
      if (
        parent.isDirectory() &&
        parent.uid === uid &&
        (parent.mode & 0o7777) === 0o700 &&
        file.isFile() &&
        file.uid === uid &&
        (file.mode & 0o7777) === 0o600 &&
        file.nlink === 1 &&
        file.size === (header ? 66 : 44)
      )
        return path;
    }
  } catch {
    // Do not include a path or OS diagnostics in configuration errors.
  }
  throw new TypeError('Invalid Error Hub credential file');
}

export const HOME_DEV_ERROR_HUB_CONNECT_ADDRESS = 'fd00:172:28::1';

const TAILNET_DNS_HOSTNAME_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net$/u;

export function validateErrorHubHost(value) {
  let origin;
  if (!/\s/u.test(value)) {
    try {
      origin = new URL(`https://${value}`);
    } catch {
      // Return a configuration error without including URL parser input.
    }
  }

  if (
    origin === undefined ||
    !TAILNET_DNS_HOSTNAME_PATTERN.test(origin.hostname) ||
    origin.port !== '8443' ||
    origin.host.toLowerCase() !== value.toLowerCase() ||
    origin.username !== '' ||
    origin.password !== '' ||
    origin.pathname !== '/' ||
    origin.search !== '' ||
    origin.hash !== ''
  ) {
    throw new TypeError(
      'Invalid INTEXURAOS_ERROR_HUB_HOST. Expected a tailnet DNS host on port 8443.'
    );
  }
  return origin.hostname;
}

export function validateErrorHubConnectAddress(address) {
  if (address !== undefined && address !== HOME_DEV_ERROR_HUB_CONNECT_ADDRESS) {
    throw new TypeError(
      'Invalid INTEXURAOS_ERROR_HUB_CONNECT_ADDRESS. Expected the Home Dev worker bridge gateway.'
    );
  }
  return address;
}

export function getErrorHubHostMapping(host, connectAddress) {
  const address = validateErrorHubConnectAddress(connectAddress);
  return address === undefined ? undefined : { hostname: validateErrorHubHost(host), address };
}
