#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { get } from 'node:https';
import process from 'node:process';

const host = process.env.ERROR_HUB_HOST;
const tokenFile = process.env.ERROR_HUB_TOKEN_FILE;
const readinessUrl = `https://${host}/health/ready`;
const probeFile = '/run/credentials/probe-worker.header';

function readCredential(path, header = false) {
  if (realpathSync(path) !== path) throw new Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.nlink !== 1 ||
      stat.size !== (header ? 66 : 44)
    )
      throw new Error();
    const text = readFileSync(fd, 'utf8');
    const token = (header ? /^Authorization: Bearer ([\w-]{43})\n$/u : /^([\w-]{43})\n$/u).exec(
      text
    )?.[1];
    if (!token || Buffer.from(token, 'base64url').toString('base64url') !== token)
      throw new Error();
    return token;
  } finally {
    closeSync(fd);
  }
}

// No proxy, redirects or response diagnostics. Verify the TLS peer even during preflight.
function status(url, token, checkWorker = false) {
  return new Promise((resolve, reject) => {
    const request = get(
      url,
      {
        agent: false,
        rejectUnauthorized: true,
        signal: AbortSignal.timeout(6000),
        headers: token ? { authorization: `Bearer ${token}` } : {},
      },
      (response) => {
        if (!checkWorker || response.statusCode !== 200) {
          resolve(response.statusCode);
          response.destroy();
          return;
        }
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          text += chunk;
          if (text.length > 1024) response.destroy(new Error());
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            const body = JSON.parse(text);
            if (body.role !== 'worker' || body.status !== 'ready') throw new Error();
            resolve(200);
          } catch {
            reject(new Error());
          }
        });
      }
    );
    request.on('error', reject);
  });
}

async function main() {
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net:8443$/iu.test(host))
    throw new Error();
  const [mode, url] = process.argv.slice(2);
  // A legacy listener answers readiness anonymously. Never send it either credential.
  if (tokenFile !== undefined && (await status(readinessUrl)) !== 401) throw new Error();

  if (mode === '--readiness' && url === readinessUrl) {
    const probe = tokenFile === undefined ? undefined : readCredential(probeFile, true);
    const result = await status(readinessUrl, probe, probe !== undefined);
    process.stdout.write(String(result));
    return;
  }

  const token = tokenFile === undefined ? 'tailnet-only' : readCredential(tokenFile);
  if (mode === '--compatibility' && url?.startsWith(`https://${host}/api/0/`)) {
    process.stdout.write(String(await status(url, token)));
    return;
  }
  if (mode !== undefined) throw new Error();

  // Keep the bearer out of the parent environment, command line and diagnostic streams.
  const child = spawn('sentry-mcp', ['--host', host, '--disable-skills=seer'], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
      SENTRY_ACCESS_TOKEN: token,
    },
    stdio: ['inherit', 'inherit', 'ignore'],
  });
  child.on('error', () => {
    process.exitCode = 1;
  });
  child.on('exit', (code) => {
    process.exitCode = code ?? 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
}

try {
  await main();
} catch {
  process.stderr.write('Error Hub MCP configuration or connection failed\n');
  process.exitCode = 1;
}
