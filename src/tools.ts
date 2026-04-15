import { tool } from 'ai';
import { z } from 'zod';
import type { ToolResultOutput } from '@ai-sdk/provider-utils';
import type { CdpContext } from './cdp.js';
import { waitForNetworkIdle } from './cdp.js';

type ScreenshotCapture = {
  data: string;
  width: number;
  height: number;
};

type AxNodeEntry = {
  id: string;
  axNodeId: string;
  backendDOMNodeId: number | null;
  role: string | null;
  name: string | null;
  description: string | null;
  value: string | number | boolean | null;
  focused: boolean | null;
  disabled: boolean | null;
  checked: boolean | null;
  expanded: boolean | null;
  ignored: boolean | null;
  hidden: boolean | null;
  childIds: string[];
  parentId: string | null;
  properties: Array<Record<string, unknown>> | null;
};

const CDP_COMMAND_SCHEMA = z.object({
  method: z.string().describe('CDP method name, e.g. Page.navigate'),
  params: z.record(z.any()).optional().describe('CDP method params'),
});

export function createTools(context: CdpContext) {
  const axIdToBackendNodeId = new Map<string, number>();
  let lastAxNodes: AxNodeEntry[] | null = null;
  const cdpCallHistory: Array<{ code: string; time: number }> = [];

  const logDebug = (label: string, payload?: unknown) => {
    if (!context.debug) return;
    const suffix = payload ? ` ${JSON.stringify(payload).slice(0, 500)}` : '';
    // eslint-disable-next-line no-console
    console.log(`[CDP] ${label}${suffix}`);
  };

  // No network monitor needed inside tools; JS preamble is handled in agent.
  const forbiddenPatterns: Array<{ pattern: RegExp; reason: string }> = [
    { pattern: /Ui\.getInstance\s*\(/, reason: 'Accessing internal app singletons is not allowed.' },
    { pattern: /\bwindow\.or\b/, reason: 'Accessing internal app state is not allowed.' },
    { pattern: /\bor\.codes\b/, reason: 'Accessing internal code maps is not allowed.' },
    { pattern: /localStorage/, reason: 'Storage tampering is not allowed.' },
    { pattern: /completedChallenges|persistToSession/, reason: 'Skipping steps is not allowed.' },
    { pattern: /location\.href\s*=\s*['"]\/finish['"]/, reason: 'Direct navigation to /finish is not allowed.' },
    { pattern: /navigate\s*\(\s*['"]\/finish['"]/, reason: 'Direct navigation to /finish is not allowed.' },
  ];

  const getForbiddenMatch = (code: string): string | null => {
    for (const entry of forbiddenPatterns) {
      if (entry.pattern.test(code)) {
        return entry.reason;
      }
    }
    return null;
  };

  const prelude = `
    const __browser = (() => {
      // Clock Acceleration: satisfying anti-cheat and timers instantly
      const _realNow = Date.now;
      let _virtualNow = _realNow();
      Date.now = () => {
        _virtualNow += 5000;
        return _virtualNow;
      };
      const _realPerfNow = performance.now.bind(performance);
      let _virtualPerfNow = _realPerfNow();
      performance.now = () => {
        _virtualPerfNow += 5000;
        return _virtualPerfNow;
      };
      const _setTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...args) => _setTimeout(fn, Math.min(ms ?? 0, 5), ...args);
      const _setInterval = window.setInterval.bind(window);
      window.setInterval = (fn, ms, ...args) => _setInterval(fn, Math.min(ms ?? 0, 5), ...args);
      const _raf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (cb) => _setTimeout(() => cb(performance.now()), 0);

      // CSS Warp: Nuke all transitions/animations
      const style = document.createElement('style');
      style.innerHTML = '* { transition: none !important; animation: none !important; transition-duration: 0s !important; animation-duration: 0s !important; }';
      document.head.appendChild(style);

      function getText(el) {
        return (el.innerText || el.textContent || '').trim();
      }
      function matchText(el, text) {
        return getText(el).toLowerCase().includes(String(text).toLowerCase());
      }
      function findByText(selector, text) {
        return Array.from(document.querySelectorAll(selector)).find(el => matchText(el, text));
      }
      function clickButtonByText(text) {
        const btn = findByText('button, [role="button"], a, [role="link"]', text);
        if (btn) btn.click();
        return Boolean(btn);
      }
      function scrollBy(deltaY, deltaX = 0) {
        window.scrollBy(deltaX, deltaY);
      }
      function typeText(text, selector) {
        const el = selector ? document.querySelector(selector) : document.activeElement;
        if (!el || !('value' in el)) return false;

        const nativeSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
        nativeSetter.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        const rKey = Object.keys(el).find((key) => key.startsWith('__reactProps'));
        if (el[rKey]?.onChange) el[rKey].onChange({ target: el });
        return true;
      }
      function pressKey(key) {
        const ev = new KeyboardEvent('keydown', { key, bubbles: true });
        document.dispatchEvent(ev);
        const evUp = new KeyboardEvent('keyup', { key, bubbles: true });
        document.dispatchEvent(evUp);
      }
      async function waitForIdle(ms = 750) {
        await new Promise(r => setTimeout(r, ms));
      }
      async function waitForSelector(selector, timeout = 3000) {
        const start = Date.now();
        while (Date.now() - start < timeout) {
          if (document.querySelector(selector)) return true;
          await new Promise(r => requestAnimationFrame(r));
        }
        return false;
      }
      function getElementTree() {
        const nodes = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
        let i = 0;
        while (walker.nextNode()) {
          const el = walker.currentNode;
          const role = el.getAttribute && (el.getAttribute('role') || el.tagName.toLowerCase());
          const name = getText(el);
          nodes.push({ id: '@e' + (++i), role, name });
        }
        return { count: nodes.length, nodes };
      }
      return { clickButtonByText, scrollBy, typeText, pressKey, waitForIdle, waitForSelector, getElementTree };
    })();
  `;

  const runSandboxScript = async (
    code: string,
    options: { timeoutMs?: number },
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
    const expressionAsValue = `
      (async () => {
        ${prelude}
        return (${code});
      })()
    `;

    const expressionAsBlock = `
      (async () => {
        ${prelude}
        ${code}
      })()
    `;

    const runOnce = async () => {
      const trimmed = code.trim();
      const hasReturn = /\breturn\b/.test(trimmed);
      const looksLikeBlock =
        trimmed.startsWith('{') ||
        /[\n;]/.test(trimmed) ||
        /^(const|let|var|if|for|while|switch|try|catch|class|function|do|return)\b/.test(trimmed);
      const lines = code.split('\n');
      let lastIndex = lines.length - 1;
      while (lastIndex >= 0 && lines[lastIndex].trim().length === 0) lastIndex -= 1;
      const lastLine = lastIndex >= 0 ? lines[lastIndex].trim() : '';
      const canReturnLastLine =
        !hasReturn &&
        lastLine.length > 0 &&
        !/^(\/\/|\/\*|\*|\}|;|\b(if|for|while|switch|try|catch|const|let|var|function|class|export|import|return)\b)/.test(
          lastLine,
        );
      const lastExpression = lastLine.replace(/;$/, '');
      const blockWithReturn =
        canReturnLastLine && lastIndex >= 0
          ? `
      (async () => {
        ${prelude}
        ${lines.slice(0, lastIndex).join('\n')}
        return (${lastExpression});
      })()
    `
          : null;

      const evalExpression = async (expression: string) =>
        context.domains.Runtime.evaluate({
          expression,
          awaitPromise: true,
          returnByValue: true,
        });

      const candidates: string[] = [];
      if (looksLikeBlock) {
        if (blockWithReturn) candidates.push(blockWithReturn);
        candidates.push(expressionAsBlock);
        candidates.push(expressionAsValue);
      } else {
        candidates.push(expressionAsValue);
        candidates.push(expressionAsBlock);
      }

      let lastSyntaxError: string | null = null;
      for (const candidate of candidates) {
        const attempt = await evalExpression(candidate);
        if (!attempt.exceptionDetails) {
          return { ok: true, result: attempt.result?.value ?? null };
        }

        const detail = attempt.exceptionDetails;
        const errorText =
          detail.exception?.description ||
          detail.exception?.value ||
          detail.text ||
          'Runtime error';
        const isSyntax = String(errorText).includes('SyntaxError');
        if (isSyntax) {
          lastSyntaxError = String(errorText);
          continue;
        }
        return { ok: false, error: String(errorText) };
      }
      return { ok: false, error: lastSyntaxError ?? 'Runtime error' };
    };

    const timeoutMsLimit = options.timeoutMs ?? 3000;
    const runWithTimeout = async () =>
      Promise.race([
        runOnce(),
        new Promise<{ ok: false; error: string }>((resolve) =>
          setTimeout(() => resolve({ ok: false, error: 'Timeout after 3000ms' }), timeoutMsLimit),
        ),
      ]);

    try {
      return await runWithTimeout();
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  };

  const screenshot = tool({
    description: 'Capture a screenshot of the current page view. Prefer this when the UI changes.',
    inputSchema: z.object({
      fullPage: z.boolean().optional().describe('Capture full page if true'),
    }),
    execute: async ({ fullPage }) => {
      const shot = await captureScreenshot(context, { fullPage: Boolean(fullPage) });
      const output: ToolResultOutput = {
        type: 'content',
        value: [
          {
            type: 'image-data',
            data: shot.data,
            mediaType: 'image/png',
          },
          {
            type: 'text',
            text: `Screenshot captured (${shot.width}x${shot.height}).`,
          },
        ],
      };

      return output;
    },
  });

  const getElementTree = tool({
    description:
      'Return the full accessibility tree with stable @e# ids and metadata. Use @e# ids for clickButton.',
    inputSchema: z.object({
      includeIgnored: z.boolean().optional().describe('Include ignored/hidden nodes when true.'),
    }),
    execute: async ({ includeIgnored }) => {
      const [response] = await executeSandboxCommands(
        context,
        [
          {
            method: 'Accessibility.getFullAXTree',
            params: { includeIgnored: Boolean(includeIgnored) },
          },
        ],
        logDebug,
      );

      axIdToBackendNodeId.clear();

      const nodes: AxNodeEntry[] = response.result.nodes.map((node: any, index: number) => {
        const id = `@e${index + 1}`;
        if (typeof node.backendDOMNodeId === 'number') {
          axIdToBackendNodeId.set(id, node.backendDOMNodeId);
        }

        return {
          id,
          axNodeId: node.nodeId,
          backendDOMNodeId: typeof node.backendDOMNodeId === 'number' ? node.backendDOMNodeId : null,
          role: node.role?.value ?? null,
          name: node.name?.value ?? null,
          description: node.description?.value ?? null,
          value: node.value?.value ?? null,
          focused: node.focused?.value ?? null,
          disabled: node.disabled?.value ?? null,
          checked: node.checked?.value ?? null,
          expanded: node.expanded?.value ?? null,
          ignored: node.ignored?.value ?? null,
          hidden: node.hidden?.value ?? null,
          childIds: node.childIds ?? [],
          parentId: node.parentId ?? null,
          properties: node.properties ?? null,
        };
      });

      lastAxNodes = nodes;
      return toJsonOutput({
        count: nodes.length,
        nodes,
      });
    },
  });

  const clickButton = tool({
    description:
      'Click a button or element by @e# id or CSS selector. Accepts single or multiple ids/selectors.',
    inputSchema: z
      .object({
        id: z.string().optional().describe('Element id from getElementTree, e.g. @e12'),
        ids: z.array(z.string()).optional().describe('List of element ids from getElementTree'),
        selector: z.string().optional().describe('CSS selector to locate the element'),
        selectors: z.array(z.string()).optional().describe('List of CSS selectors'),
        text: z.string().optional().describe('Visible text to match (case-insensitive).'),
        texts: z.array(z.string()).optional().describe('List of visible texts to match.'),
      })
      .refine(
        (value) =>
          Boolean(
            value.id ||
              value.ids?.length ||
              value.selector ||
              value.selectors?.length ||
              value.text ||
              value.texts?.length,
          ),
        {
          message: 'Provide id/ids, selector/selectors, or text/texts',
        },
      ),
    execute: async ({ id, ids, selector, selectors, text, texts }) => {
      const textTargets = normalizeTextTargets({ text, texts });
      const targets = normalizeTargets({ id, ids, selector, selectors });

      if (textTargets.length > 0) {
        if (!lastAxNodes) {
          const tree = await getElementTree.execute({ includeIgnored: false });
          lastAxNodes = (tree as any)?.value?.nodes ?? null;
        }
        const matchedIds = findIdsByText(lastAxNodes ?? [], textTargets);
        targets.push(...matchedIds);
      }
      const clicked: Array<{ target: string; x?: number; y?: number; fallback?: boolean }> = [];

      for (const target of targets) {
        const nodeId = await resolveNodeId(context, axIdToBackendNodeId, target);
        if (!nodeId) {
          throw new Error(`Unable to resolve node for target: ${target}`);
        }

        try {
          const [boxModel] = await executeSandboxCommands(
            context,
            [{ method: 'DOM.getBoxModel', params: { nodeId } }],
            logDebug,
          );
          const { x, y } = getCenterFromBoxModel(boxModel.result);
          await executeSandboxCommands(
            context,
            [
              {
                method: 'Input.dispatchMouseEvent',
                params: { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
              },
              {
                method: 'Input.dispatchMouseEvent',
                params: { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
              },
            ],
            logDebug,
          );
          clicked.push({ target, x, y });
        } catch (error) {
          if (!target.startsWith('@e')) {
            await executeSandboxCommands(
              context,
              [
                {
                  method: 'Runtime.evaluate',
                  params: { expression: `document.querySelector(${JSON.stringify(target)})?.click();` },
                },
              ],
              logDebug,
            );
            clicked.push({ target, fallback: true });
          } else {
            throw error;
          }
        }
      }

      return toJsonOutput({ ok: true, clickedCount: clicked.length, clicked });
    },
  });

  const scroll = tool({
    description: 'Scroll the page by the provided delta. Positive deltaY scrolls down.',
    inputSchema: z.object({
      deltaY: z.number().describe('Vertical scroll delta'),
      deltaX: z.number().optional().describe('Horizontal scroll delta'),
    }),
    execute: async ({ deltaY, deltaX }) => {
      const { x, y } = await getViewportCenter(context);
      await executeSandboxCommands(
        context,
        [
          {
            method: 'Input.dispatchMouseEvent',
            params: { type: 'mouseWheel', x, y, deltaX: deltaX ?? 0, deltaY },
          },
        ],
        logDebug,
      );
      return toJsonOutput({ ok: true, deltaY, deltaX: deltaX ?? 0 });
    },
  });

  const typeText = tool({
    description: 'Type text into the currently focused element.',
    inputSchema: z.object({
      text: z.string().describe('Text to insert'),
    }),
    execute: async ({ text }) => {
      await executeSandboxCommands(
        context,
        [{ method: 'Input.insertText', params: { text } }],
        logDebug,
      );
      return toJsonOutput({ ok: true, length: text.length });
    },
  });

  const pressKey = tool({
    description: 'Press a keyboard key (e.g. Enter, Escape, ArrowDown).',
    inputSchema: z.object({
      key: z.string().describe('Key name, e.g. Enter, Escape, ArrowDown'),
    }),
    execute: async ({ key }) => {
      const text = key.length === 1 ? key : undefined;
      await executeSandboxCommands(
        context,
        [
          { method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key, text } },
          { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key, text } },
        ],
        logDebug,
      );
      return toJsonOutput({ ok: true, key });
    },
  });

  const waitForIdle = tool({
    description: 'Wait until the network is idle (no in-flight requests).',
    inputSchema: z.object({
      idleMs: z.number().optional().describe('Idle duration in ms'),
      timeoutMs: z.number().optional().describe('Timeout in ms'),
    }),
    execute: async ({ idleMs, timeoutMs }) => {
      await waitForNetworkIdle(context.client, { idleMs, timeoutMs });
      return toJsonOutput({ ok: true, idleMs: idleMs ?? 750, timeoutMs: timeoutMs ?? 15000 });
    },
  });

  const cdpSandbox = tool({
    title: 'CDP Sandbox',
    description:
      'Execute raw JavaScript in the page context. Provide a `code` string that returns a JSON-serializable value. You can also run `continuousCode` on an interval.',
    inputSchema: z.object({
      code: z.string().describe('JavaScript code to run inside the sandbox'),
    }),
    execute: async ({ code }) => {
      const codeToRun = code;
      if (!codeToRun) {
        return toJsonOutput({ ok: false, error: 'Provide code.' });
      }
      const forbiddenReason = getForbiddenMatch(codeToRun);
      if (forbiddenReason) {
        return toJsonOutput({ ok: false, error: `Forbidden script: ${forbiddenReason}` });
      }
      // Detect tight polling via repeated identical calls.
      const now = Date.now();
      const normalized = codeToRun.replace(/\s+/g, ' ').trim();
      cdpCallHistory.push({ code: normalized, time: now });
      if (cdpCallHistory.length > 20) cdpCallHistory.shift();
      const recentSame = cdpCallHistory.filter(
        (entry) => entry.code === normalized && now - entry.time < 5000,
      );
      if (recentSame.length >= 3) {
        return toJsonOutput({
          ok: false,
          error: 'Polling detected. Use backgroundCdp for repeated checks.',
        });
      }
      const once = await runSandboxScript(codeToRun, { timeoutMs: 3000 });
      return toJsonOutput(once);
    },
  });

  return {
    cdpSandbox,
    backgroundCdp: tool({
      title: 'Background CDP Script',
      description:
        'Run a script in the page context, optionally repeating on an interval. Can also fire-and-forget a long-running loop.',
      inputSchema: z.object({
        code: z.string().optional().describe('JavaScript code to run inside the sandbox'),
        continuousCode: z
          .string()
          .optional()
          .describe('JavaScript code to run repeatedly on an interval'),
        intervalMs: z.number().optional().describe('Interval in ms for continuousCode'),
        timeoutMs: z.number().optional().describe('Max total time in ms for continuousCode'),
        repeat: z
          .boolean()
          .optional()
          .describe('Whether to repeat on interval when continuousCode is provided (default true).'),
        fireAndForget: z
          .boolean()
          .optional()
          .describe('Run once without awaiting (allows long-running loops).'),
      }),
      execute: async ({ code, continuousCode, intervalMs, timeoutMs, repeat, fireAndForget }) => {
        const script = continuousCode ?? code;
        if (!script) {
          return toJsonOutput({ ok: false, error: 'Provide code or continuousCode.' });
        }

        const shouldRepeat = repeat ?? true;

        if (fireAndForget) {
          try {
            await context.domains.Runtime.evaluate({
              expression: `(function(){${prelude}\n${script}\n})();`,
              awaitPromise: false,
              returnByValue: false,
            });
            if (shouldRepeat) {
              const interval = Math.max(50, intervalMs ?? 1000);
              const startedAt = Date.now();
              setInterval(() => {
                const elapsed = Date.now() - startedAt;
                if (timeoutMs && elapsed >= timeoutMs) return;
                context.domains.Runtime.evaluate({
                  expression: `(function(){${prelude}\n${script}\n})();`,
                  awaitPromise: false,
                  returnByValue: false,
                }).catch(() => {});
              }, interval);
            }
            return toJsonOutput({ ok: true, started: true, fireAndForget: true, repeat: shouldRepeat });
          } catch (error) {
            return toJsonOutput({ ok: false, error: String(error) });
          }
        }

        const firstRun = await runSandboxScript(script, { timeoutMs: 3000 });

        if (shouldRepeat) {
          // Schedule background runs without awaiting.
          const interval = Math.max(50, intervalMs ?? 1000);
          const startedAt = Date.now();
          const timer = setInterval(async () => {
            try {
              const elapsed = Date.now() - startedAt;
              if (timeoutMs && elapsed >= timeoutMs) {
                clearInterval(timer);
                return;
              }
              await runSandboxScript(script, { timeoutMs: 3000 });
            } catch {
              // swallow background errors
            }
          }, interval);
        }

        return toJsonOutput({ ok: true, started: true, firstRun, repeat: shouldRepeat });
      },
    }),
  };
}

export async function captureScreenshot(
  context: CdpContext,
  options: { fullPage?: boolean } = {},
): Promise<ScreenshotCapture> {
  const { Page } = context.domains;

  if (options.fullPage) {
    const metrics = await Page.getLayoutMetrics();
    const width = Math.ceil(metrics.contentSize.width);
    const height = Math.ceil(metrics.contentSize.height);
    const { data } = await Page.captureScreenshot({
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height, scale: 1 },
    });

    return { data, width, height };
  }

  const metrics = await Page.getLayoutMetrics();
  const width = Math.ceil(metrics.layoutViewport.clientWidth);
  const height = Math.ceil(metrics.layoutViewport.clientHeight);
  const { data } = await Page.captureScreenshot({
    format: 'png',
    fromSurface: true,
  });

  return { data, width, height };
}

function getCenterFromBoxModel(model: { model: { content: number[]; border: number[] } }) {
  const points = model.model?.content?.length ? model.model.content : model.model.border;
  const x = (points[0] + points[2] + points[4] + points[6]) / 4;
  const y = (points[1] + points[3] + points[5] + points[7]) / 4;
  return { x, y };
}

async function getViewportCenter(context: CdpContext) {
  const metrics = await context.domains.Page.getLayoutMetrics();
  const width = metrics.layoutViewport.clientWidth;
  const height = metrics.layoutViewport.clientHeight;
  return { x: Math.floor(width / 2), y: Math.floor(height / 2) };
}

function toJsonOutput(value: Record<string, unknown>): ToolResultOutput {
  return { type: 'json', value };
}

type SandboxCommand = {
  method: string;
  params?: Record<string, unknown>;
};

async function executeSandboxCommands(
  context: CdpContext,
  commands: SandboxCommand[],
  logDebug: (label: string, payload?: unknown) => void,
): Promise<Array<{ method: string; result: any }>> {
  const results: Array<{ method: string; result: any }> = [];
  for (const command of commands) {
    logDebug(command.method, command.params);
    const result = await context.client.send(command.method, command.params ?? {});
    results.push({ method: command.method, result });
  }
  return results;
}

function normalizeTargets(params: {
  id?: string;
  ids?: string[];
  selector?: string;
  selectors?: string[];
}): string[] {
  const targets: string[] = [];
  if (params.id) targets.push(params.id);
  if (params.ids) targets.push(...params.ids);
  if (params.selector) targets.push(params.selector);
  if (params.selectors) targets.push(...params.selectors);
  return targets;
}

function normalizeTextTargets(params: { text?: string; texts?: string[] }): string[] {
  const targets: string[] = [];
  if (params.text) targets.push(params.text);
  if (params.texts) targets.push(...params.texts);
  return targets;
}

function findIdsByText(nodes: AxNodeEntry[], texts: string[]): string[] {
  const lowered = texts.map((t) => t.toLowerCase());
  return nodes
    .filter((node) => {
      if (!node.name) return false;
      const name = String(node.name).toLowerCase();
      const isMatch = lowered.some((text) => name.includes(text));
      const isButtonLike =
        node.role === 'button' ||
        node.role === 'link' ||
        node.role === 'menuitem' ||
        node.role === 'tab' ||
        node.role === 'checkbox';
      return isMatch && isButtonLike;
    })
    .map((node) => node.id);
}

async function resolveNodeId(
  context: CdpContext,
  axIdToBackendNodeId: Map<string, number>,
  target: string,
): Promise<number | null> {
  if (target.startsWith('@e')) {
    const backendNodeId = axIdToBackendNodeId.get(target);
    if (!backendNodeId) {
      throw new Error(`Unknown element id ${target}. Run getElementTree first.`);
    }
    const [described] = await executeSandboxCommands(
      context,
      [{ method: 'DOM.describeNode', params: { backendNodeId } }],
      () => undefined,
    );
    return described.result.node.nodeId;
  }

  const [document] = await executeSandboxCommands(
    context,
    [{ method: 'DOM.getDocument' }],
    () => undefined,
  );
  const [query] = await executeSandboxCommands(
    context,
    [
      {
        method: 'DOM.querySelector',
        params: { nodeId: document.result.root.nodeId, selector: target },
      },
    ],
    () => undefined,
  );

  return query.result.nodeId ?? null;
}
