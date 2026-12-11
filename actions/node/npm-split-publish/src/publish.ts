// Second half of the split publish: uploads what `pack` produced, in manifest
// order. Run it on a GitHub-hosted runner in a job with `id-token: write`:
// npm trusted publishing (OIDC) does not accept self-hosted runners.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ManifestEntry, readManifest } from './manifest';
import { isPublished } from './registry';
import { CommandError, RunResult, Runner } from './run';
import { readPackedManifest } from './tarball';

export const NPMJS_HOST = 'registry.npmjs.org';
export const GITHUB_PACKAGES_HOST = 'npm.pkg.github.com';
/**
 * Our registry (Verdaccio + OIDC). It accepts a GitHub Actions OIDC token with
 * this audience as the npm token: no stored secret. The publishing job must
 * run in the protected `npm-publish` environment, which the registry's allow
 * entry requires.
 */
export const OWN_REGISTRY_HOST = 'npm.platforma.bio';
export const OWN_REGISTRY_AUDIENCE = 'https://npm.platforma.bio';

export interface Credentials {
  /** Token for npm.pkg.github.com (the job's GITHUB_TOKEN). Sent nowhere else. */
  npmAuthToken?: string;
  /**
   * Legacy registry.npmjs.org token. npm tries OIDC first and uses it only if
   * the exchange fails. Leave empty to require trusted publishing.
   */
  npmjsFallbackToken?: string;
}

export interface PublishOptions extends Credentials {
  /** Directory with the tarballs and manifest.jsonl. */
  dir: string;
  /** Adds `--access public` to every upload, as `pnpm -r publish --access public` did. */
  accessPublic: boolean;
  /** npm config file written for the uploads; nothing else is read. */
  userconfig: string;
}

export interface PublishDeps {
  run: Runner;
  log: (message: string) => void;
  group: <T>(title: string, fn: () => Promise<T>) => Promise<T>;
  /**
   * A GitHub Actions OIDC token for `audience`. Called before every upload to
   * the own registry: the tokens live minutes, a publish run can take longer.
   */
  oidcToken?: (audience: string) => Promise<string>;
}

// Env var names the generated npm config refers to; npm expands them when it
// reads the file, so the file itself holds no secret.
const NPM_AUTH_TOKEN_VAR = 'NPM_AUTH_TOKEN';
const NPMJS_FALLBACK_TOKEN_VAR = 'NPMJS_FALLBACK_TOKEN';
const OWN_REGISTRY_TOKEN_VAR = 'NPM_PLATFORMA_OIDC_TOKEN';

/**
 * npm config (userconfig) for uploading `entries`. Every registry must be
 * https on a supported host: npm attaches a token by host whatever the
 * scheme, and the GitHub token must reach GitHub Packages only. Throws before
 * anything is uploaded otherwise.
 */
export function npmrcFor(entries: ManifestEntry[], credentials: Credentials): string {
  const lines = new Set<string>();
  for (const registry of new Set(entries.map((e) => e.registry))) {
    let url: URL;
    try {
      url = new URL(registry);
    } catch {
      throw new Error(`${registry}: not a URL`);
    }
    if (url.protocol !== 'https:') {
      throw new Error(`${registry}: only https registries are supported`);
    }
    if (url.username || url.password || url.port) {
      throw new Error(`${registry}: registry URLs with credentials or a port are not supported`);
    }
    switch (url.hostname) {
      case NPMJS_HOST:
        if (credentials.npmjsFallbackToken) {
          lines.add(`//${NPMJS_HOST}/:_authToken=\${${NPMJS_FALLBACK_TOKEN_VAR}}`);
        }
        break;
      case GITHUB_PACKAGES_HOST:
        if (!credentials.npmAuthToken) {
          throw new Error(`${registry}: npm-auth-token is empty`);
        }
        lines.add(`//${GITHUB_PACKAGES_HOST}/:_authToken=\${${NPM_AUTH_TOKEN_VAR}}`);
        break;
      case OWN_REGISTRY_HOST:
        // Filled per upload with a fresh OIDC token (publishTarballs).
        lines.add(`//${OWN_REGISTRY_HOST}/:_authToken=\${${OWN_REGISTRY_TOKEN_VAR}}`);
        break;
      default:
        throw new Error(
          `${registry}: no credentials for this registry (supported: ${NPMJS_HOST}, ${GITHUB_PACKAGES_HOST}, ${OWN_REGISTRY_HOST})`,
        );
    }
  }
  return [...lines].map((l) => l + '\n').join('');
}

/**
 * npm applies a packed publishConfig for every key not given on the command
 * line. Keys that could send the upload or its credentials elsewhere, or
 * change how npm authenticates, are refused; `registry` must be the entry's.
 */
const FORBIDDEN_PUBLISH_CONFIG = new Set([
  '_auth', '_authtoken', '_password', 'always-auth', 'auth-type', 'ca', 'cafile', 'cert', 'certfile',
  'email', 'globalconfig', 'https-proxy', 'key', 'keyfile', 'noproxy', 'otp', 'password', 'proxy',
  'strict-ssl', 'token', 'userconfig', 'username',
]);

export function checkPackedPublishConfig(label: string, publishConfig: unknown, registry: string): void {
  if (publishConfig === undefined) return;
  if (typeof publishConfig !== 'object' || publishConfig === null) {
    throw new Error(`${label}: packed publishConfig is not an object`);
  }
  for (const [key, value] of Object.entries(publishConfig)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_PUBLISH_CONFIG.has(lower) || lower.startsWith('//') || /^@[^/]+:registry$/.test(lower)) {
      throw new Error(`${label}: packed publishConfig sets '${key}', which the split publish does not allow`);
    }
    if (lower === 'registry' && String(value).replace(/\/+$/, '') !== registry.replace(/\/+$/, '')) {
      throw new Error(`${label}: packed publishConfig.registry ${String(value)} is not ${registry}`);
    }
  }
}

/** `npm publish` arguments for one entry. Lifecycle scripts already ran during pack. */
export function publishArgs(entry: ManifestEntry, dir: string, accessPublic: boolean): string[] {
  // `--flag=value` keeps a value from being read as an option, on top of the
  // manifest validation.
  const args = ['publish', path.resolve(dir, entry.file), '--ignore-scripts', `--registry=${entry.registry}`];
  // Always explicit. With the default tag npm 11 refuses a prerelease or a
  // version below the highest published one; the old path (npm 10 under
  // pnpm) tagged those `latest`, so that stays the default.
  args.push(`--tag=${entry.tag || 'latest'}`);
  if (accessPublic) {
    args.push('--access=public');
  } else if (entry.access) {
    args.push(`--access=${entry.access}`);
  }
  return args;
}

/**
 * Uploads every entry not yet in its registry, in manifest order, stopping at
 * the first failure. Re-runnable: published versions are skipped.
 */
export async function publishTarballs(options: PublishOptions, deps: PublishDeps): Promise<ManifestEntry[]> {
  const { dir, accessPublic, userconfig } = options;
  const { run, log, group } = deps;

  const entries = readManifest(dir);
  if (entries.length === 0) {
    log('Nothing to publish.');
    return [];
  }
  // npm publishes whatever name/version the tarball holds, so the manifest
  // alone is not enough: check every tarball before the first upload.
  for (const entry of entries) {
    const label = `${entry.name}@${entry.version}`;
    const tarball = path.join(dir, entry.file);
    if (!fs.existsSync(tarball)) {
      throw new Error(`${label}: ${entry.file} is missing from ${dir}`);
    }
    const packed = readPackedManifest(tarball) as { name?: unknown; version?: unknown; publishConfig?: unknown };
    if (packed.name !== entry.name || packed.version !== entry.version) {
      throw new Error(`${label}: ${entry.file} contains ${String(packed.name)}@${String(packed.version)}`);
    }
    checkPackedPublishConfig(label, packed.publishConfig, entry.registry);
  }

  fs.writeFileSync(userconfig, npmrcFor(entries, options));
  // npm reads a project .npmrc from its working directory. The tarball
  // directory comes from another job's artifact, so npm runs from an empty
  // directory instead and gets the tarballs by absolute path.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-publish-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NPM_CONFIG_USERCONFIG: userconfig,
    [NPM_AUTH_TOKEN_VAR]: options.npmAuthToken ?? '',
    [NPMJS_FALLBACK_TOKEN_VAR]: options.npmjsFallbackToken ?? '',
    [OWN_REGISTRY_TOKEN_VAR]: '',
  };
  const envRun: Runner = (command, args, runOptions) => run(command, args, { ...runOptions, env });

  const published: ManifestEntry[] = [];
  for (const entry of entries) {
    const label = `${entry.name}@${entry.version}`;
    if (await isPublished(entry.name, entry.version, entry.registry, cwd, envRun)) {
      log(`${label}: already in ${entry.registry}, skipping`);
      continue;
    }
    // Each upload gets its own env: a fresh OIDC token for the own registry
    // (tokens live minutes), nothing extra for the others.
    let uploadEnv = env;
    if (new URL(entry.registry).hostname === OWN_REGISTRY_HOST) {
      if (!deps.oidcToken) throw new Error(`${label}: no OIDC token source for ${OWN_REGISTRY_HOST}`);
      uploadEnv = { ...env, [OWN_REGISTRY_TOKEN_VAR]: await deps.oidcToken(OWN_REGISTRY_AUDIENCE) };
      // npm 11 sees GitHub's OIDC variables and first tries its own
      // trusted-publishing exchange against this registry (a token with an
      // audience the registry refuses: a 401 in its log on every upload).
      // The token above is all it needs.
      delete uploadEnv.ACTIONS_ID_TOKEN_REQUEST_URL;
      delete uploadEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    }
    const { result, args } = await upload(entry, label, publishArgs(entry, dir, accessPublic), (title, uploadArgs) =>
      group(title, () => run('npm', uploadArgs, { cwd, echo: true, env: uploadEnv })),
    log);
    if (result.code !== 0) {
      // A version the lookup could not see, e.g. a restricted package queried
      // without a token on a re-run: the registry refuses it as a duplicate.
      // npmjs: "You cannot publish over ..."; our registry (Verdaccio): E409
      // "this package is already present". E409 counts only for our registry:
      // on npmjs a 409 can be a transient conflict, not a duplicate.
      const output = result.stderr + result.stdout;
      const own = new URL(entry.registry).hostname === OWN_REGISTRY_HOST;
      if (/You cannot publish over the previously published versions/.test(output) || (own && /E409|this package is already present/.test(output))) {
        log(`${label}: already in ${entry.registry} (refused as a duplicate), skipping`);
        continue;
      }
      throw new CommandError(['npm', ...args].join(' '), result);
    }
    published.push(entry);
  }
  return published;
}

/**
 * npm logs a provenance statement in sigstore's transparency log (Rekor) and
 * aborts the upload when the log refuses it. A Rekor outage then stops every
 * release.
 */
const TLOG_ERROR = /TLOG_CREATE_ENTRY_ERROR/;

/**
 * One upload. When the transparency log refuses the provenance statement, the
 * upload is retried once; a second refusal publishes the package without
 * provenance (npm turns it on by itself under trusted publishing only while
 * the setting is at its default). The registry does not get the package when
 * the log refuses it; were it there after all, the next attempt is refused as
 * a duplicate, which the caller skips.
 */
export async function upload(
  entry: ManifestEntry,
  label: string,
  args: string[],
  attempt: (title: string, args: string[]) => Promise<RunResult>,
  log: (message: string) => void,
): Promise<{ result: RunResult; args: string[] }> {
  const title = `${label} -> ${entry.registry}`;
  const refusedByLog = (result: RunResult) => result.code !== 0 && TLOG_ERROR.test(result.stderr + result.stdout);

  let result = await attempt(title, args);
  if (!refusedByLog(result)) return { result, args };

  log(`${label}: the transparency log refused the provenance statement, retrying once`);
  result = await attempt(`${title} (retry)`, args);
  if (!refusedByLog(result)) return { result, args };

  log(`${label}: the transparency log refused it again, publishing without provenance`);
  const withoutProvenance = [...args, '--provenance=false'];
  return { result: await attempt(`${title} (without provenance)`, withoutProvenance), args: withoutProvenance };
}
