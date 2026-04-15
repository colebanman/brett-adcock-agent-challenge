import { launch, type LaunchedChrome, Launcher } from 'chrome-launcher';
import CDP from 'chrome-remote-interface';

type CDPClient = any;

type CDPDomains = {
  Page: any;
  DOM: any;
  Network: any;
  Runtime: any;
  Accessibility: any;
  Input: any;
};

export type CdpContext = {
  chrome: LaunchedChrome;
  client: CDPClient;
  domains: CDPDomains;
  debug: boolean;
  url: string;
};

export type LaunchOptions = {
  url: string;
  headless: boolean;
  debug?: boolean;
};

export async function launchBrowser(options: LaunchOptions): Promise<CdpContext> {
  const chromePath = resolveChromePath();
  const chromeFlags = [
    '--disable-background-networking',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--metrics-recording-only',
    '--mute-audio',
    '--window-size=1280,720',
    '--autoplay-policy=user-gesture-required',
  ];

  if (options.headless) {
    chromeFlags.push('--headless=new');
  }

  const chrome = await launch({
    chromeFlags,
    logLevel: 'silent',
    chromePath,
  });

  const target = await CDP.New({ port: chrome.port });
  const client = await CDP({ port: chrome.port, target });

  const domains: CDPDomains = {
    Page: client.Page,
    DOM: client.DOM,
    Network: client.Network,
    Runtime: client.Runtime,
    Accessibility: client.Accessibility,
    Input: client.Input,
  };

  await Promise.all([
    domains.Page.enable(),
    domains.DOM.enable(),
    domains.Network.enable(),
    domains.Runtime.enable(),
    domains.Accessibility.enable(),
  ]);

  await navigateAndWaitForLoad(client, options.url);

  return {
    chrome,
    client,
    domains,
    debug: Boolean(options.debug),
    url: options.url,
  };
}

function resolveChromePath(): string | undefined {
  const envPath =
    process.env.CHROME_PATH ||
    process.env.CHROMIUM_PATH ||
    process.env.GOOGLE_CHROME_PATH ||
    undefined;
  if (envPath) return envPath;
  try {
    return Launcher.getFirstInstallation();
  } catch {
    return undefined;
  }
}

export async function closeBrowser(context: CdpContext): Promise<void> {
  try {
    await context.client.close();
  } catch (error) {
    // Ignore close errors.
  }

  try {
    await context.chrome.kill();
  } catch (error) {
    // Ignore kill errors.
  }
}

export async function navigateAndWaitForLoad(client: CDPClient, url: string): Promise<void> {
  const loadPromise = waitForLoadEvent(client);
  await client.Page.navigate({ url });
  await loadPromise;
  await waitForNetworkIdle(client, { idleMs: 750, timeoutMs: 15000 });
}

export async function waitForLoadEvent(client: CDPClient): Promise<void> {
  await new Promise<void>((resolve) => {
    const handler = () => {
      client.removeListener('Page.loadEventFired', handler);
      resolve();
    };

    client.on('Page.loadEventFired', handler);
  });
}

export async function waitForNetworkIdle(
  client: CDPClient,
  options: { idleMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const idleMs = options.idleMs ?? 750;
  const timeoutMs = options.timeoutMs ?? 15000;

  return new Promise<void>((resolve) => {
    let inflight = 0;
    let lastActivity = Date.now();
    const start = Date.now();

    const onRequest = () => {
      inflight += 1;
      lastActivity = Date.now();
    };

    const onFinished = () => {
      inflight = Math.max(0, inflight - 1);
      lastActivity = Date.now();
    };

    const cleanup = () => {
      client.removeListener('Network.requestWillBeSent', onRequest);
      client.removeListener('Network.loadingFinished', onFinished);
      client.removeListener('Network.loadingFailed', onFinished);
      clearInterval(timer);
    };

    const timer = setInterval(() => {
      const now = Date.now();
      const idleFor = now - lastActivity;
      if (inflight === 0 && idleFor >= idleMs) {
        cleanup();
        resolve();
        return;
      }

      if (now - start >= timeoutMs) {
        cleanup();
        resolve();
      }
    }, 50);

    client.on('Network.requestWillBeSent', onRequest);
    client.on('Network.loadingFinished', onFinished);
    client.on('Network.loadingFailed', onFinished);
  });
}
