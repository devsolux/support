// The text of a release: what changed, how each platform is signed, how to check a file and how to update.
import { APP, REPOSITORY, fileName } from './project.mjs';
import { DESCRIPTIONS } from './plan.mjs';

const macosFirstStart = (version) => `### First start on macOS

macOS blocks a downloaded copy, because Apple has not notarized it. SoluxHub installs it without this step.

1. Open \`${fileName('macos-aarch64', '.dmg', version)}\`, or \`macos-x86_64\` on a Mac with an Intel processor, and drag ${APP} to Applications.
2. Open ${APP} once and close the message.
3. Open **System Settings → Privacy & Security**, find the message about ${APP} and click **Open Anyway**.`;

const windowsFirstStart = `### First start on Windows

Windows SmartScreen warns about the installer, because it has no Authenticode signature. Check the file as described above, then choose **More info → Run anyway**.`;

// Until nobody has that copy any more. Its uninstallers keep the data unless a person ticks the box.
const oldCopy = `### If you have the copy from December 11, 2026

${APP} was published once before, also as version 1.0.0. SoluxHub never replaces an app with the same version, and the new installer cannot remove an \`.msi\`. Remove that copy once, then install this version:

- **macOS:** quit ${APP} and move it to the Trash.
- **Windows:** uninstall ${APP} in **Settings → Apps**. Leave **Delete the application data** unchecked.
- **Linux:** delete the old AppImage, or remove the package if you installed the \`.deb\` or \`.rpm\`.

Your notes and settings are stored elsewhere and stay.`;

export function releaseNotes({ version, changes, plan, repository = REPOSITORY }) {
  const example = fileName('linux-x86_64', '.AppImage', version);
  const parts = [
    changes || 'This version has no section in the changelog.',
    `## Install and update

- **By hand:** quit ${APP}, download the file for your computer below and install it over the old version. Your notes and settings stay.
- **With SoluxHub**, the DevSolux launcher for macOS, Linux and Windows: it installs ${APP} and its updates. It is not available to the public yet.

${APP} does not look for new versions itself.`,
    oldCopy,
    `## Signatures

| Platform | Besides Sigstore |
| --- | --- |
| macOS | The app is ${DESCRIPTIONS[plan.macos]}. |
| Windows | ${plan.windows === 'azure' ? `Authenticode: ${DESCRIPTIONS.azure}.` : `The files are ${DESCRIPTIONS.none}.`} |
| Linux | Linux has no signature of its own for an AppImage. |

Every file has a Sigstore signature, \`<file>.sigstore.json\`. It proves that the release workflow of this repository built the file for this version. Check a download with [cosign](https://docs.sigstore.dev/cosign/system_config/installation/):

\`\`\`sh
cosign verify-blob ${example} \\
  --bundle ${example}.sigstore.json \\
  --certificate-identity https://github.com/${repository}/.github/workflows/release.yml@refs/tags/v${version} \\
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
\`\`\``,
  ];
  if (plan.macos !== 'notarized') parts.push(macosFirstStart(version));
  if (plan.windows !== 'azure') parts.push(windowsFirstStart);
  parts.push(`### Requirements

- macOS 13 or later. \`macos-aarch64\` is for Apple silicon, \`macos-x86_64\` for Intel.
- Windows 10 or 11. \`windows-x64\` is for Intel and AMD, \`windows-arm64\` for ARM. The installer needs no administrator rights.
- Linux with glibc 2.39 or later, for example Ubuntu 24.04, Debian 13, Fedora 40 or RHEL 10. Make the \`.AppImage\` executable and start it.`);
  return `${parts.join('\n\n')}\n`;
}
