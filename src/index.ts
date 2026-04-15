import dotenv from 'dotenv';
import { launchBrowser, closeBrowser } from './cdp.js';
import { runAgent } from './agent.js';

dotenv.config();

const TARGET_URL = 'https://serene-frangipane-7fd25b.netlify.app/';

const headless = process.env.HEADLESS === '1';
const debug = process.env.CDP_DEBUG === '1';

async function main() {
  const context = await launchBrowser({ url: TARGET_URL, headless, debug });

  const shutdown = async () => {
    await closeBrowser(context);
  };

  process.on('SIGINT', () => {
    shutdown().finally(() => process.exit(0));
  });

  process.on('SIGTERM', () => {
    shutdown().finally(() => process.exit(0));
  });

  try {
    await runAgent(context);
  } finally {
    await closeBrowser(context);
  }
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error);
  process.exit(1);
});
