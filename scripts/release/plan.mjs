// Decides once how each platform is signed. It learns only which secrets are set, never their values.

const APPLE_LOGIN = ['APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID'];
const APPLE_KEY = ['APPLE_API_KEY', 'APPLE_API_ISSUER', 'APPLE_API_PRIVATE_KEY'];
const APPLE_CERTIFICATE = ['APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD'];
const AZURE = [
  'AZURE_TENANT_ID',
  'AZURE_CLIENT_ID',
  'AZURE_CLIENT_SECRET',
  'AZURE_SIGNING_ENDPOINT',
  'AZURE_SIGNING_ACCOUNT',
  'AZURE_SIGNING_PROFILE',
];
export const NAMES = [...APPLE_LOGIN, ...APPLE_KEY, ...APPLE_CERTIFICATE, ...AZURE];

/** The macOS signatures from the weakest to the strongest. A release never gets a weaker one than the last. */
export const STRENGTH = ['none', 'ad-hoc', 'developer-id', 'notarized'];

export const DESCRIPTIONS = {
  notarized: 'signed with the Developer ID of DevSolux and notarized by Apple',
  'developer-id': 'signed with the Developer ID of DevSolux, but not notarized by Apple',
  'ad-hoc': 'signed without a name (ad hoc) and not notarized',
  azure: 'the program, the uninstaller and the installer have an Authenticode signature with a timestamp',
  none: 'without an Authenticode signature',
};

/** Reads the variables HAS_<name>, which the workflow sets to true or false. */
export const present = (env = process.env) => NAMES.filter((name) => env[`HAS_${name}`] === 'true');

/** Returns the plan, or throws if a set of secrets is incomplete in a way that must not stay unnoticed. */
export function choose(set) {
  const has = (names) => names.every((name) => set.includes(name));
  const missing = (names) => names.filter((name) => !set.includes(name));
  for (const names of [APPLE_LOGIN, APPLE_KEY, APPLE_CERTIFICATE])
    if (!has(names) && missing(names).length < names.length)
      throw new Error(`Set all of ${names.join(', ')} or none of them. Missing: ${missing(names).join(', ')}.`);

  const notes = [];
  let macos = 'ad-hoc';
  let notary = '';
  if (has(APPLE_CERTIFICATE)) {
    notary = has(APPLE_LOGIN) ? 'apple-id' : has(APPLE_KEY) ? 'api-key' : '';
    macos = notary ? 'notarized' : 'developer-id';
    if (!notary)
      notes.push(['warning', 'No Apple ID and no API key are set, so the Mac app is signed but not notarized.']);
  } else {
    const unused = has(APPLE_LOGIN) || has(APPLE_KEY);
    notes.push([
      'warning',
      `APPLE_CERTIFICATE is not set, so the Mac app gets a signature without a name.${
        unused ? ' Apple notarizes only apps with a Developer ID, so its credentials stay unused.' : ''
      }`,
    ]);
  }
  const windows = has(AZURE) ? 'azure' : 'none';
  if (windows === 'none')
    notes.push([
      'notice',
      `The Windows files get no Authenticode signature. Missing: ${missing(AZURE).join(', ')}. Their Sigstore signature is the proof of origin.`,
    ]);
  return { macos, notary, windows, notes };
}
