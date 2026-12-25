# harnix

[简体中文](./README.md) | English

A unified, embeddable TypeScript / Node.js Agent Harness framework providing consistent execution, streaming events, tool loops, permission control, and session abstractions for host applications such as **LLM-Wiki** and **Sage**.

## Packages

| Package | Description |
|---|---|
| `@harnix/core` | Zero-heavy-dependency core contracts: `Harness`, `HarnessCapabilities`, `HarnessEvent`, `HarnessTool`, `PermissionHandler`, `HarnixError`, `HarnixSettings`, and `createPolicyPermissionHandler` |
| `@harnix/native` | Hand-crafted Harness using native `fetch` + SSE streaming, supporting multi-turn tool-use loops for OpenAI-compatible and Anthropic APIs |
| `@harnix/pi` | Pi Harness adapter wrapping `@mariozechner/pi-ai` into the unified `Harness` interface and event stream |
| `@harnix/acp` | ACP adapter connecting to any ACP-compatible external agent over stdio JSON-RPC 2.0 (with concurrency limits, allowlisted env passthrough, process-group cleanup, and `probeAcpAgent`) |
| `harnix` | Aggregate entry package exporting `createHarness`, `listHarnessDescriptors`, and `probeHarness`, and re-exporting all sub-packages above |
| `@harnix/cli` | Example CLI supporting `--harness native \| pi \| acp` for single-turn prompts and interactive REPL |

## Host Integration Skill

The repository includes a built-in integration skill at [`skills/harnix-integrate/`](skills/harnix-integrate/SKILL.md), covering offline `.tgz` packaging (`node scripts/pack-tarballs.mjs --out <host>/vendor/harnix`), per-implementation Harness settings architecture, runtime/permission bridging, and static verification:

```bash
node skills/harnix-integrate/scripts/verify_integration.mjs --host <host-dir>
```

## Development & Verification

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

## Integration Example

```ts
import { NativeHarness } from '@harnix/native';
import { PiHarness } from '@harnix/pi';
import { AcpHarness } from '@harnix/acp';
import type { Harness } from '@harnix/core';

const harness: Harness = new NativeHarness({
  provider: {
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: process.env.OPENAI_API_KEY!,
    model: 'gpt-4o-mini',
  },
});

for await (const event of harness.stream({ input: 'Hello harnix!' })) {
  if (event.type === 'text.delta') process.stdout.write(event.text);
}
```

## CLI Examples

```bash
# Use Native Harness
node packages/cli/dist/bin.js --harness native --api-key "$OPENAI_API_KEY" -p "What time is it?"

# Use Pi Harness
node packages/cli/dist/bin.js --harness pi --provider anthropic --api-key "$ANTHROPIC_API_KEY" --model claude-sonnet-4 -p "Hello"

# Connect to an external ACP Agent
node packages/cli/dist/bin.js --harness acp --acp-command my-acp-agent
```
