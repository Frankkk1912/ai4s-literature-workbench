import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { FulltextError } from '../errors.js';

const execute = promisify(execFile);
const URL_ENV = 'AI4S_FULLTEXT_BROWSER_URL';
export const INSTITUTIONAL_NEXT_ACTION =
  'Use fulltext_session_open to open your configured gateway, or connect to your campus network or VPN. ' +
  'Browser sign-in does not share cookies with the Fulltext HTTP client. For cookie-only access, download in the browser or use Zotero Find Available PDF. ' +
  'If campus VPN/IP access may have changed, submit only unverified items with a new request_id and route_policy oa_then_institutional.';

export interface BrowserLauncher {
  available(): boolean;
  openUrl(url: string): Promise<void>;
}

export function createSystemBrowser({
  platform = process.platform,
  env = process.env,
  run = async (command: string, args: string[], childEnv: NodeJS.ProcessEnv) => {
    await execute(command, args, { env: childEnv, shell: false, windowsHide: true, timeout: 15_000 });
  },
} = {}): BrowserLauncher {
  const supported = platform === 'darwin' || platform === 'win32'
    || (platform === 'linux' && Boolean(env.DISPLAY || env.WAYLAND_DISPLAY));
  let launchFailed = false;
  return {
    available: () => supported && !launchFailed,
    async openUrl(url) {
      if (!supported) throw new FulltextError('BROWSER_LAUNCH_FAILED');
      try {
        if (platform === 'win32') {
          // Only this fixed script is parsed. ShellExecute receives the URL
          // string from the environment as the target for the default handler.
          const powershell = win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
          await run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
            'Start-Process -FilePath $env:AI4S_FULLTEXT_BROWSER_URL -ErrorAction Stop'],
          { ...env, [URL_ENV]: url });
        } else {
          await run(platform === 'darwin' ? 'open' : 'xdg-open', [url], env);
        }
        launchFailed = false;
      } catch {
        launchFailed = true;
        throw new FulltextError('BROWSER_LAUNCH_FAILED');
      }
    },
  };
}
