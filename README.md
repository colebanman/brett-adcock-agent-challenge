# Hyperdrive Agent

A fast computer-use agent built for Brett Adcock's agent challenge.

It ships in two modes:

- `npm run no-ai`: runs the deterministic precompiled solver and typically finishes in under 3 seconds
- `npm run ai-nocheat`: generates a fresh solution at runtime using a model with CDP tool access

This repo is the cleaned-up public version of the project I originally submitted to the challenge.

## What It Does

The agent drives Chrome directly over the Chrome DevTools Protocol instead of using a slower browser automation stack.

Core ideas:

- launch a clean Chrome instance and connect over CDP
- inspect the page once up front
- expose a minimal tool surface to the model
- speed up waits and UI transitions inside the page
- include a deterministic non-AI baseline for repeatable runs

## Results

- deterministic solver: usually under 3 seconds
- AI solver: usually around 20 to 35 seconds
- AI runs are non-deterministic and may occasionally fail or take longer

Example AI run metrics:

```json
{
  "timeSec": 22.19,
  "inputTokens": 256911,
  "outputTokens": 1022,
  "totalTokens": 257933,
  "estimatedCostUsd": 0.636462
}
```

## Requirements

- Node.js 18+
- Google Chrome installed locally
- `AI_GATEWAY_API_KEY` only if you want to run the AI mode

## Setup

```bash
npm install
cp .env.example .env
```

Optional environment variables:

- `AI_GATEWAY_API_KEY`: required for `npm run ai-nocheat`
- `HEADLESS=1`: run Chrome headless
- `CDP_DEBUG=1`: log raw CDP activity
- `CHROME_PATH=/absolute/path/to/chrome`: override auto-detected Chrome path
- `TARGET_URL=https://...`: override the default challenge URL for the deterministic script

## Run

Deterministic solver:

```bash
npm run no-ai
```

AI solver:

```bash
npm run ai-nocheat
```

## Output

- `tool-log.jsonl` is generated during AI runs and overwritten on each start
- runtime metrics are printed to stdout at the end of a run

## Repo Notes

- this is a small CLI project, not a framework
- the deterministic path exists as a reproducible baseline
- the AI path is included because the interesting part of the challenge was generating a fresh browser strategy on demand

## Resume-Safe One-Liner

Built a CDP-based computer-use agent that completed Brett Adcock's agent challenge in under 3 seconds with a deterministic solver, plus an on-demand AI mode that generates fresh browser actions at runtime.
