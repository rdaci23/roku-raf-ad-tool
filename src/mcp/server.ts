#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBrightScriptSnippet } from '../shared/brsCodeGenerator.js';
import { importHarArchive } from '../shared/harImporter.js';
import { inspectStreamManifest } from '../shared/manifestInspector.js';
import { validateAdTag } from '../shared/rafValidator.js';
import { scanRokuChannelRepo } from '../shared/repoScanner.js';
import {
  DEFAULT_RAF_RUNTIME_PREFS,
  type ChaosFaultMode,
  type RafPlaybackMode,
  type RokuAdPolicyContext,
  type RokuMediaType,
} from '../shared/types.js';
import { auditVendorAdRequestUrl } from '../shared/vendorTemplates.js';
import { detectLanIp } from '../server/networkInfo.js';
import {
  captureRokuScreenshot,
  launchExternalChannelOnRoku,
  queryRokuDeviceInfo,
  queryRokuPerformance8080,
} from '../server/rokuBridge.js';
import { fetchAndUnwrapAdTag } from '../server/tagProxy.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: McpToolAnnotations;
  inputSchema: Record<string, unknown>;
}

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

function getApiBase(): string {
  const port = process.env.PORT || '4321';
  return process.env.RAF_API_URL || `http://127.0.0.1:${port}`;
}

function getLanBase(): string {
  const port = process.env.PORT || '4321';
  return `http://${detectLanIp()}:${port}`;
}

export const TOOLS: McpToolDefinition[] = [
  {
    name: 'validate_ad_tag',
    description:
      'Validate a VAST (2.0-4.2), VMAP (1.0), or FreeWheel SmartXML string or remote URL against Roku RAF & Roku Ad-Load Certification policies, unrolling Wrapper chains.',
    annotations: {
      title: 'Validate Ad Tag',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Remote or local VAST/VMAP/SmartXML tag URL to fetch and unwrap' },
        xml: { type: 'string', description: 'Raw VAST, VMAP, or SmartXML string (if not passing url)' },
        mediaType: {
          type: 'string',
          enum: ['movie', 'episode', 'shortFormVideo', 'live', 'season', 'special'],
          description: 'Optional Roku content mediaType for short-form / midroll spacing policy checks',
        },
        contentLengthSec: {
          type: 'number',
          description: 'Optional content duration in seconds for Roku Ad-Load Certification policy checks',
        },
      },
    },
  },
  {
    name: 'inspect_stream_manifest',
    description: 'Inspect an HLS (.m3u8) or MPEG-DASH (.mpd) manifest for variants, #EXT-X-DATERANGE, #EXT-X-DISCONTINUITY, and SCTE-35 ad cues.',
    annotations: {
      title: 'Inspect Stream Manifest',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL of the .m3u8 or .mpd manifest' },
        text: { type: 'string', description: 'Raw manifest content (if not passing url)' },
      },
    },
  },
  {
    name: 'audit_vendor_ad_url',
    description: 'Audit a GAM, Google DAI, SpringServe, Publica, or FreeWheel CTV ad request URL for RIDA, Limit Ad Tracking, US-Privacy, GPP, and correlator compliance.',
    annotations: {
      title: 'Audit Vendor Ad Request URL',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'Full outbound Roku ad request URL' },
      },
    },
  },
  {
    name: 'generate_raf_brightscript',
    description: 'Generate copy-ready Roku BrightScript SceneGraph Task code using Roku_Ads.brs for csai, csai-stitched, csai-skippable, ssai, ssai-live, or google-dai.',
    annotations: {
      title: 'Generate RAF BrightScript',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['mode', 'adTagOrStreamUrl'],
      properties: {
        mode: {
          type: 'string',
          enum: ['csai', 'csai-stitched', 'csai-skippable', 'ssai', 'ssai-live', 'google-dai'],
        },
        adTagOrStreamUrl: { type: 'string' },
        contentUrl: { type: 'string' },
      },
    },
  },
  {
    name: 'scan_roku_channel_repo',
    description:
      'Statically scan a Roku BrightScript / SceneGraph channel directory (manifest, .brs, .xml) for RAF certification violations, Render-thread violations, RIDA/LAT privacy leaks, and Roku OS 16 runtime crashes.',
    annotations: {
      title: 'Scan Roku Channel Repository',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Path to the Roku channel source directory containing manifest' },
      },
    },
  },
  {
    name: 'roku_device_status',
    description: 'Query ECP device info, model, OS version, RIDA, and developer mode status of a Roku device on the LAN.',
    annotations: {
      title: 'Query Roku Device Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['ip'],
      properties: {
        ip: { type: 'string', description: 'Roku LAN IPv4 address on your local network' },
      },
    },
  },
  {
    name: 'cue_live_scte35_break',
    description: 'Cue an immediate SCTE-35 / #EXT-X-DATERANGE ad break in the local Live Linear HLS sliding-window stream.',
    annotations: {
      title: 'Cue Live SCTE-35 Ad Break',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', default: 'roku-tv' },
        durationSec: { type: 'number', default: 10 },
      },
    },
  },
  {
    name: 'get_session_beacon_audit',
    description: 'Retrieve captured beacons, Expected-vs-Actual beacon diff, quartile timing drift, and Roku Certification checks for a session.',
    annotations: {
      title: 'Get Session Beacon Audit',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', default: 'roku-tv' },
        toleranceSec: { type: 'number', default: 1.5 },
      },
    },
  },
  {
    name: 'capture_roku_screenshot',
    description: 'Capture a developer channel screenshot from a Roku device via /plugin_inspect.',
    annotations: {
      title: 'Capture Roku Screenshot',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['ip', 'password'],
      properties: {
        ip: { type: 'string' },
        password: { type: 'string' },
        sessionId: { type: 'string', default: 'roku-tv' },
      },
    },
  },
  {
    name: 'import_har_file',
    description: 'Import and audit a Charles / mitmproxy .har capture file from disk.',
    annotations: {
      title: 'Import HAR Capture File',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Path to .har file' },
      },
    },
  },
  {
    name: 'roku_performance_profile',
    description:
      'Query Roku OS Debug Server (:8080) chanperf, r2d2_bitmaps, and sgnodes for live Channel RAM (MB), CPU %, GPU Texture VRAM utilization %, and SceneGraph node count.',
    annotations: {
      title: 'Profile Roku Performance (:8080)',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['ip'],
      properties: {
        ip: { type: 'string', description: 'Roku LAN IPv4 address' },
      },
    },
  },
  {
    name: 'attach_external_roku_channel',
    description:
      'Deep-link launch (/launch) or warm input (/input) into ANY sideloaded dev or installed Roku channel with contentId & mediaType without overwriting the dev slot.',
    annotations: {
      title: 'Attach External Roku Channel',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['ip', 'contentId', 'mediaType'],
      properties: {
        ip: { type: 'string' },
        channelId: { type: 'string', default: 'dev' },
        contentId: { type: 'string' },
        mediaType: {
          type: 'string',
          enum: ['movie', 'episode', 'shortFormVideo', 'live', 'season', 'special'],
        },
        useInputIfRunning: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'configure_chaos_fault',
    description:
      'Configure Ad Chaos / Network Fault injection on local /proxy/tag and Mock endpoints to test Roku channel resilience against ad server outages.',
    annotations: {
      title: 'Configure Ad Chaos Fault',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['mode'],
      properties: {
        mode: {
          type: 'string',
          enum: [
            'none',
            'latency',
            'http-503',
            'http-429',
            'timeout-hang',
            'corrupt-xml',
            'empty-vast-303',
            'drop-wrapper-hop',
            'media-500',
          ],
        },
        delayMs: { type: 'number', default: 0 },
        dropAtHop: { type: 'number', default: 2 },
      },
    },
  },
];

export async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'validate_ad_tag') {
    const policy: RokuAdPolicyContext | undefined =
      args.mediaType || args.contentLengthSec
        ? {
            mediaType: args.mediaType ? (String(args.mediaType) as RokuMediaType) : undefined,
            contentLengthSec: args.contentLengthSec ? Number(args.contentLengthSec) : undefined,
          }
        : undefined;
    if (typeof args.url === 'string' && args.url) {
      const unwrapped = await fetchAndUnwrapAdTag(args.url);
      return validateAdTag(unwrapped.rawXml, {
        preParsed: unwrapped.parsed,
        expandedUrl: unwrapped.expandedUrl,
        policy,
      });
    }
    return validateAdTag(String(args.xml || ''), { policy });
  }

  if (name === 'inspect_stream_manifest') {
    const raw =
      typeof args.url === 'string' && args.url
        ? await fetch(args.url).then((r) => r.text())
        : String(args.text || '');
    return inspectStreamManifest(raw);
  }

  if (name === 'audit_vendor_ad_url') {
    return auditVendorAdRequestUrl(String(args.url || ''));
  }

  if (name === 'generate_raf_brightscript') {
    return {
      code: generateBrightScriptSnippet({
        mode: (args.mode as RafPlaybackMode) || 'csai',
        adTagOrStreamUrl: String(args.adTagOrStreamUrl),
        contentUrl: args.contentUrl ? String(args.contentUrl) : `${getLanBase()}/media/content-main.mp4`,
        prefs: DEFAULT_RAF_RUNTIME_PREFS,
      }),
    };
  }

  if (name === 'roku_device_status') {
    return queryRokuDeviceInfo(String(args.ip));
  }

  if (name === 'cue_live_scte35_break') {
    const resp = await fetch(`${getApiBase()}/api/live/cue-break`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: args.sessionId || 'roku-tv',
        durationSec: Number(args.durationSec || 10),
      }),
    });
    return resp.json();
  }

  if (name === 'get_session_beacon_audit') {
    const sid = encodeURIComponent(String(args.sessionId || 'roku-tv'));
    const tol = Number(args.toleranceSec || 1.5);
    const resp = await fetch(`${getApiBase()}/api/audit?session=${sid}&toleranceSec=${tol}`);
    return resp.json();
  }

  if (name === 'capture_roku_screenshot') {
    const shot = await captureRokuScreenshot({
      ip: String(args.ip),
      password: String(args.password),
      sessionId: String(args.sessionId || 'roku-tv'),
    });
    return { id: shot.id, deviceIp: shot.deviceIp, timestamp: shot.timestamp, mimeType: shot.mimeType };
  }

  if (name === 'import_har_file') {
    const raw = readFileSync(resolve(String(args.path)), 'utf8');
    return importHarArchive(raw);
  }

  if (name === 'scan_roku_channel_repo') {
    return scanRokuChannelRepo(resolve(String(args.path)));
  }

  if (name === 'roku_performance_profile') {
    return queryRokuPerformance8080(String(args.ip));
  }

  if (name === 'attach_external_roku_channel') {
    return launchExternalChannelOnRoku({
      ip: String(args.ip),
      channelId: args.channelId ? String(args.channelId) : 'dev',
      contentId: String(args.contentId),
      mediaType: (args.mediaType as RokuMediaType) || 'episode',
      useInputIfRunning: Boolean(args.useInputIfRunning),
    });
  }

  if (name === 'configure_chaos_fault') {
    const resp = await fetch(`${getApiBase()}/api/chaos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: (args.mode as ChaosFaultMode) || 'none',
        delayMs: Number(args.delayMs || 0),
        dropAtHop: Number(args.dropAtHop || 2),
      }),
    });
    return resp.json();
  }

  throw new Error(`Unknown MCP tool: ${name}`);
}

export async function processJsonRpcRequest(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
  if (req.method === 'notifications/initialized') return null;

  if (req.method === 'initialize') {
    const requestedVersion = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '';
    const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
      ? requestedVersion
      : '2025-03-26';
    return {
      jsonrpc: '2.0',
      id: req.id ?? null,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'roku-raf-ad-tool', version: '1.1.0' },
      },
    };
  }

  if (req.method === 'ping') {
    return { jsonrpc: '2.0', id: req.id ?? null, result: {} };
  }

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: req.id ?? null,
      result: { tools: TOOLS },
    };
  }

  if (req.method === 'tools/call') {
    try {
      const toolName = String(req.params?.name || '');
      const toolArgs = (req.params?.arguments as Record<string, unknown>) ?? {};
      const data = await callTool(toolName, toolArgs);
      return {
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
  }

  if (req.id !== undefined) {
    return {
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  return null;
}

let useHeaderFraming = false;

function sendResponse(payload: unknown): void {
  const json = JSON.stringify(payload);
  if (useHeaderFraming) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  const response = await processJsonRpcRequest(req);
  if (response) {
    sendResponse(response);
  }
}

export function startMcpStdioServer(): void {
  let rawBuf = Buffer.alloc(0);
  process.stdin.on('data', (chunk: Buffer) => {
    rawBuf = Buffer.concat([rawBuf, chunk]);

    while (rawBuf.length > 0) {
      const str = rawBuf.toString('utf8');
      if (str.startsWith('Content-Length:')) {
        useHeaderFraming = true;
        const sepIdx = rawBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerPart = rawBuf.subarray(0, sepIdx).toString('utf8');
        const lenMatch = headerPart.match(/Content-Length:\s*(\d+)/i);
        const bodyLen = lenMatch ? Number.parseInt(lenMatch[1], 10) : 0;
        const totalLen = sepIdx + 4 + bodyLen;
        if (rawBuf.length < totalLen) return;
        const bodyStr = rawBuf.subarray(sepIdx + 4, totalLen).toString('utf8');
        rawBuf = rawBuf.subarray(totalLen);
        void handleRequest(JSON.parse(bodyStr) as JsonRpcRequest);
      } else {
        const nlIdx = rawBuf.indexOf('\n');
        if (nlIdx === -1) return;
        const line = rawBuf.subarray(0, nlIdx).toString('utf8').trim();
        rawBuf = rawBuf.subarray(nlIdx + 1);
        if (line) {
          void handleRequest(JSON.parse(line) as JsonRpcRequest);
        }
      }
    }
  });
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return fileURLToPath(import.meta.url) === resolve(process.argv[1]);
  }
}

if (isMainModule()) {
  startMcpStdioServer();
}
