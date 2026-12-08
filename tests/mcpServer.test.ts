import { spawn } from 'node:child_process';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOOLS, processJsonRpcRequest } from '../src/mcp/server.js';
import { createAppServer } from '../src/server/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MCP_ENTRY = join(ROOT, 'src', 'mcp', 'server.ts');

function runMcpSession(
  messages: unknown[],
  useContentLengthFraming: boolean,
  extraEnv: Record<string, string> = {}
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', MCP_ENTRY], {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: Array<Record<string, unknown>> = [];
    let rawOut = Buffer.alloc(0);

    child.stdout.on('data', (chunk: Buffer) => {
      rawOut = Buffer.concat([rawOut, chunk]);

      while (rawOut.length > 0) {
        const str = rawOut.toString('utf8');
        if (str.startsWith('Content-Length:')) {
          const sep = rawOut.indexOf('\r\n\r\n');
          if (sep === -1) break;
          const hdr = rawOut.subarray(0, sep).toString('utf8');
          const m = hdr.match(/Content-Length:\s*(\d+)/i);
          const len = m ? Number.parseInt(m[1], 10) : 0;
          if (rawOut.length < sep + 4 + len) break;
          const body = rawOut.subarray(sep + 4, sep + 4 + len).toString('utf8');
          rawOut = rawOut.subarray(sep + 4 + len);
          responses.push(JSON.parse(body));
        } else {
          const nl = rawOut.indexOf('\n');
          if (nl === -1) break;
          const line = rawOut.subarray(0, nl).toString('utf8').trim();
          rawOut = rawOut.subarray(nl + 1);
          if (line) responses.push(JSON.parse(line));
        }
      }

      if (responses.length >= messages.filter((m) => (m as { id?: unknown }).id !== undefined).length) {
        child.kill();
        resolve(responses);
      }
    });

    child.on('error', reject);
    setTimeout(() => {
      child.kill();
      resolve(responses);
    }, 10000);

    for (const msg of messages) {
      const json = JSON.stringify(msg);
      if (useContentLengthFraming) {
        child.stdin.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
      } else {
        child.stdin.write(`${json}\n`);
      }
    }
  });
}

function getResponseById(
  responses: Array<Record<string, unknown>>,
  id: number
): Record<string, unknown> {
  const found = responses.find((r) => r.id === id);
  expect(found, `Expected JSON-RPC response with id=${id}`).toBeDefined();
  return found!;
}

function parseToolResult(
  responses: Array<Record<string, unknown>>,
  id: number
): Record<string, unknown> {
  const response = getResponseById(responses, id);
  const result = response.result as { content: Array<{ text: string }>; isError?: boolean };
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe('MCP Stdio Server (100% Tool Coverage, Annotations & Framing)', () => {
  const { server: apiServer, db } = createAppServer({ port: 0, dbPath: ':memory:' });
  let apiBaseUrl = '';

  let mockEcpServer: http.Server;
  let mockEcpPort = 0;
  const ecpRequests: string[] = [];

  let mockDevServer: http.Server;
  let mockDevPort = 0;

  let mockDebugServer: net.Server;
  let mockDebugPort = 0;

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      apiServer.listen(0, '127.0.0.1', () => {
        const addr = apiServer.address() as AddressInfo;
        apiBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    // Mock Roku ECP HTTP server (:8060)
    mockEcpServer = http.createServer((req, res) => {
      const reqUrl = req.url || '/';
      ecpRequests.push(`${req.method} ${reqUrl}`);

      if (reqUrl === '/query/device-info') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
          <device-info>
            <friendly-device-name>Living Room Roku Ultra</friendly-device-name>
            <model-name>Roku Ultra</model-name>
            <model-number>4802X</model-number>
            <serial-number>X01000TEST01</serial-number>
            <software-version>16.0.0</software-version>
            <software-build>4192</software-build>
            <developer-enabled>true</developer-enabled>
            <advertising-id>8a9e4c12-51f0-4f88-9b30-77d1c0ffee42</advertising-id>
          </device-info>`);
        return;
      }

      if (reqUrl === '/query/apps') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end('<apps><app id="dev" type="appl" version="1.2.3">Partner Test Channel</app></apps>');
        return;
      }

      if (reqUrl === '/query/active-app') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end('<active-app><app id="dev">Partner Test Channel</app></active-app>');
        return;
      }

      if (reqUrl.startsWith('/launch/') || reqUrl.startsWith('/input')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      mockEcpServer.listen(0, '127.0.0.1', () => {
        mockEcpPort = (mockEcpServer.address() as AddressInfo).port;
        resolve();
      });
    });

    // Mock Roku Dev HTTP Digest server (:80) for /plugin_inspect & screenshot asset
    mockDevServer = http.createServer((req, res) => {
      const auth = req.headers.authorization || '';
      if (!auth.startsWith('Digest ')) {
        res.writeHead(401, {
          'WWW-Authenticate': 'Digest realm="rokudev", nonce="testnonce123", qop="auth"',
        });
        res.end('Unauthorized');
        return;
      }

      if (req.url === '/plugin_inspect' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><img src="/pkgs/dev.jpg?time=12345" /></body></html>');
        return;
      }

      if (req.url?.startsWith('/pkgs/dev.jpg')) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      mockDevServer.listen(0, '127.0.0.1', () => {
        mockDevPort = (mockDevServer.address() as AddressInfo).port;
        resolve();
      });
    });

    // Mock Roku OS Debug TCP Server (:8080)
    mockDebugServer = net.createServer((socket) => {
      socket.write('Roku OS 16.0 Debug Console\r\n> ');
      socket.on('data', (chunk) => {
        const cmd = chunk.toString('utf8');
        if (cmd.includes('chanperf')) {
          socket.write(
            'channel: mem=33788KiB{anon=7772,file=17004,shared=9012,swap=0},%cpu=26{user=20,sys=6}\r\n> '
          );
        }
        if (cmd.includes('r2d2_bitmaps')) {
          socket.write('Available texture memory 66052352 used 33947648 max 100000000\r\n> ');
        }
        if (cmd.includes('sgnodes')) {
          socket.write('<All_Nodes node-count="42"><MainScene /><Video /></All_Nodes>\r\n> ');
        }
      });
    });

    await new Promise<void>((resolve) => {
      mockDebugServer.listen(0, '127.0.0.1', () => {
        mockDebugPort = (mockDebugServer.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => apiServer.close(() => resolve())),
      new Promise<void>((resolve) => mockEcpServer.close(() => resolve())),
      new Promise<void>((resolve) => mockDevServer.close(() => resolve())),
      new Promise<void>((resolve) => mockDebugServer.close(() => resolve())),
    ]);
    db.close();
  });

  it('exposes all 13 MCP tools with complete MCP ToolAnnotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint)', async () => {
    const listResp = await processJsonRpcRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = ((listResp?.result as { tools: typeof TOOLS })?.tools) ?? [];
    expect(tools).toHaveLength(13);

    for (const tool of tools) {
      expect(tool.name).toBeTruthy();
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.annotations).toBeDefined();
      expect(typeof tool.annotations.readOnlyHint).toBe('boolean');
      expect(typeof tool.annotations.destructiveHint).toBe('boolean');
      expect(typeof tool.annotations.idempotentHint).toBe('boolean');
      expect(typeof tool.annotations.openWorldHint).toBe('boolean');
    }

    // Verify mutating tools are explicitly marked non-readOnly
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));
    expect(byName.get('cue_live_scte35_break')?.readOnlyHint).toBe(false);
    expect(byName.get('attach_external_roku_channel')?.readOnlyHint).toBe(false);
    expect(byName.get('configure_chaos_fault')?.readOnlyHint).toBe(false);
    expect(byName.get('configure_chaos_fault')?.idempotentHint).toBe(true);
    expect(byName.get('audit_vendor_ad_url')?.readOnlyHint).toBe(true);
    expect(byName.get('audit_vendor_ad_url')?.openWorldHint).toBe(false);
    expect(byName.get('roku_device_status')?.openWorldHint).toBe(true);
  });

  it('handles initialize, tools/list, and local static/validator tools over Content-Length framed stdio', async () => {
    const responses = await runMcpSession(
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'audit_vendor_ad_url',
            arguments: {
              url: 'https://pubads.g.doubleclick.net/gampad/ads?iu=/123/roku&rdid=ROKU_ADS_TRACKING_ID&idtype=rida&is_lat=ROKU_ADS_LIMIT_TRACKING&correlator=ROKU_ADS_CACHE_BUSTER&us_privacy=1YNN',
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'generate_raf_brightscript',
            arguments: {
              mode: 'csai-skippable',
              adTagOrStreamUrl: 'https://ads.example.com/skippable.xml',
              contentUrl: 'https://cdn.example.com/main.mp4',
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'scan_roku_channel_repo',
            arguments: {
              path: join(ROOT, 'roku-channel'),
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'validate_ad_tag',
            arguments: {
              url: `${apiBaseUrl}/mock/vast/wrapper-chain.xml?session=mcp-wrap&depth=2`,
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'validate_ad_tag',
            arguments: {
              xml: `<?xml version="1.0" encoding="UTF-8"?>
                <vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0">
                  <vmap:AdBreak timeOffset="00:02:00" breakType="linear" breakId="mid-1">
                    <vmap:AdSource><vmap:AdTagURI>https://ads.example.com/m1.xml</vmap:AdTagURI></vmap:AdSource>
                  </vmap:AdBreak>
                </vmap:VMAP>`,
              mediaType: 'shortFormVideo',
              contentLengthSec: 300,
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: {
            name: 'import_har_file',
            arguments: {
              path: join(ROOT, 'samples', 'public-gam-roku-capture.har'),
            },
          },
        },
      ],
      true,
      { RAF_API_URL: apiBaseUrl }
    );

    expect(responses).toHaveLength(8);
    const initResult = getResponseById(responses, 1).result as {
      protocolVersion: string;
      serverInfo: { name: string };
    };
    expect(initResult.serverInfo.name).toBe('roku-raf-ad-tool');
    expect(initResult.protocolVersion).toBe('2025-03-26');

    const toolsList = (getResponseById(responses, 2).result as { tools: typeof TOOLS }).tools;
    expect(toolsList).toHaveLength(13);

    const auditContent = parseToolResult(responses, 3);
    expect(auditContent.score).toBe(100);

    const brsContent = parseToolResult(responses, 4);
    expect(brsContent.code).toContain('skipOverlayNode');
    expect(brsContent.code).toContain('https://ads.example.com/skippable.xml');

    const scanContent = parseToolResult(responses, 5);
    expect(scanContent.rafReady).toBe(true);
    expect(scanContent.score).toBe(100);

    const unwrappedVast = parseToolResult(responses, 6) as {
      validForRaf: boolean;
      parsed: { wrapperHops: unknown[] };
    };
    expect(unwrappedVast.validForRaf).toBe(true);
    expect(unwrappedVast.parsed.wrapperHops).toHaveLength(3);

    const policyVast = parseToolResult(responses, 7) as { issues: Array<{ code: string }> };
    expect(policyVast.issues.some((i) => i.code === 'ROKU_POLICY_SHORTFORM_MIDROLL')).toBe(true);

    const harResult = parseToolResult(responses, 8) as { source: string; auditReport: Record<string, unknown> };
    expect(harResult.source).toBe('har_import');
    expect(harResult.auditReport).toBeDefined();
  });

  it('handles newline-delimited JSON-RPC framing and local API tools (manifest, live SCTE-35 cue, beacon audit, chaos)', async () => {
    // Seed a session with expected + actual beacons before calling get_session_beacon_audit
    const sessionId = 'mcp-audit-session';
    await fetch(`${apiBaseUrl}/mock/vast/single-preroll.xml?session=${sessionId}`);
    for (const ev of ['impression', 'start', 'firstQuartile', 'midpoint', 'thirdQuartile', 'complete']) {
      await fetch(
        `${apiBaseUrl}/api/beacon/hit?session=${sessionId}&event=${ev}&adId=preroll-spot-1&podId=preroll`,
        { headers: { 'User-Agent': 'Roku/DVP-16.0' } }
      );
    }

    const responses = await runMcpSession(
      [
        { jsonrpc: '2.0', id: 10, method: 'ping' },
        {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'inspect_stream_manifest',
            arguments: {
              text: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXTINF:5.0,\nseg1.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:5.0,\nad1.ts\n#EXT-X-ENDLIST\n',
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'inspect_stream_manifest',
            arguments: {
              url: `${apiBaseUrl}/mock/ssai/stream.m3u8?session=mcp-ssai`,
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: {
            name: 'cue_live_scte35_break',
            arguments: {
              sessionId: 'mcp-live',
              durationSec: 15,
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 14,
          method: 'tools/call',
          params: {
            name: 'get_session_beacon_audit',
            arguments: {
              sessionId,
              toleranceSec: 10,
            },
          },
        },
      ],
      false,
      { RAF_API_URL: apiBaseUrl }
    );

    expect(responses).toHaveLength(5);
    expect(getResponseById(responses, 10).result).toEqual({});

    const rawManifest = parseToolResult(responses, 11);
    expect(rawManifest.format).toBe('HLS');
    expect(rawManifest.adCues).toHaveLength(1);

    const remoteManifest = parseToolResult(responses, 12) as {
      format: string;
      adCues: Array<{ type: string }>;
    };
    expect(remoteManifest.format).toBe('HLS');
    expect(remoteManifest.adCues.some((c) => c.type === 'DATERANGE')).toBe(true);

    const cueRes = parseToolResult(responses, 13) as { cue: { durationSec: number; scte35Base64: string } };
    expect(cueRes.cue.durationSec).toBe(15);
    expect(cueRes.cue.scte35Base64).toBeTruthy();

    const auditRes = parseToolResult(responses, 14) as {
      expectedCount: number;
      matchedCount: number;
      certScore: number;
    };
    expect(auditRes.expectedCount).toBe(6);
    expect(auditRes.matchedCount).toBe(6);
    expect(auditRes.certScore).toBe(100);

    // Sequentially enable and clear Ad Chaos fault injection via configure_chaos_fault
    const chaosOnResponses = await runMcpSession(
      [
        {
          jsonrpc: '2.0',
          id: 15,
          method: 'tools/call',
          params: {
            name: 'configure_chaos_fault',
            arguments: {
              mode: 'http-503',
              delayMs: 20,
              dropAtHop: 2,
            },
          },
        },
      ],
      false,
      { RAF_API_URL: apiBaseUrl }
    );
    const chaosOn = parseToolResult(chaosOnResponses, 15) as { mode: string; delayMs: number };
    expect(chaosOn.mode).toBe('http-503');
    expect(chaosOn.delayMs).toBe(20);

    const faultedTag = await fetch(`${apiBaseUrl}/mock/vast/single-preroll.xml?session=mcp-chaos-check`);
    expect(faultedTag.status).toBe(503);

    const chaosOffResponses = await runMcpSession(
      [
        {
          jsonrpc: '2.0',
          id: 16,
          method: 'tools/call',
          params: {
            name: 'configure_chaos_fault',
            arguments: {
              mode: 'none',
            },
          },
        },
      ],
      false,
      { RAF_API_URL: apiBaseUrl }
    );
    const chaosOff = parseToolResult(chaosOffResponses, 16) as { mode: string };
    expect(chaosOff.mode).toBe('none');

    const healthyTag = await fetch(`${apiBaseUrl}/mock/vast/single-preroll.xml?session=mcp-chaos-check`);
    expect(healthyTag.status).toBe(200);
  });

  it('executes all 4 Roku LAN device MCP tools end-to-end (device status, screenshot, :8080 profiler, external channel attach)', async () => {
    ecpRequests.length = 0;

    const responses = await runMcpSession(
      [
        {
          jsonrpc: '2.0',
          id: 20,
          method: 'tools/call',
          params: {
            name: 'roku_device_status',
            arguments: { ip: '127.0.0.1' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: {
            name: 'capture_roku_screenshot',
            arguments: {
              ip: '127.0.0.1',
              password: 'test-dev-password',
              sessionId: 'mcp-shot',
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 22,
          method: 'tools/call',
          params: {
            name: 'roku_performance_profile',
            arguments: { ip: '127.0.0.1' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 23,
          method: 'tools/call',
          params: {
            name: 'attach_external_roku_channel',
            arguments: {
              ip: '127.0.0.1',
              channelId: 'dev',
              contentId: 'ep-404',
              mediaType: 'episode',
              useInputIfRunning: false,
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 24,
          method: 'tools/call',
          params: {
            name: 'attach_external_roku_channel',
            arguments: {
              ip: '127.0.0.1',
              contentId: 'ep-405',
              mediaType: 'movie',
              useInputIfRunning: true,
            },
          },
        },
      ],
      false,
      {
        RAF_API_URL: apiBaseUrl,
        ROKU_ECP_PORT: String(mockEcpPort),
        ROKU_DEV_PORT: String(mockDevPort),
        ROKU_DEBUG_PORT: String(mockDebugPort),
      }
    );

    expect(responses).toHaveLength(5);

    const status = parseToolResult(responses, 20);
    expect(status.reachable).toBe(true);
    expect(status.friendlyName).toBe('Living Room Roku Ultra');
    expect(status.modelNumber).toBe('4802X');
    expect(status.developerEnabled).toBe(true);

    const shot = parseToolResult(responses, 21);
    expect(shot.deviceIp).toBe('127.0.0.1');
    expect(shot.mimeType).toBe('image/jpeg');
    expect(shot.id).toBeTruthy();

    const perf = parseToolResult(responses, 22);
    expect(perf.reachable).toBe(true);
    expect(perf.channelMemKib).toBe(33788);
    expect(perf.cpuTotalPct).toBe(26);
    expect(perf.textureUsedBytes).toBe(33947648);
    expect(perf.textureUtilizationPct).toBe(33.9);
    expect(perf.sgNodeCount).toBe(42);

    const attachCold = parseToolResult(responses, 23);
    expect(attachCold.status).toBe(200);
    expect(attachCold.activeDevAppTitle).toBe('Partner Test Channel');
    expect(String(attachCold.endpoint)).toContain('/launch/dev?contentId=ep-404&mediaType=episode');

    const attachWarm = parseToolResult(responses, 24);
    expect(attachWarm.status).toBe(200);
    expect(String(attachWarm.endpoint)).toContain('/input?contentId=ep-405&mediaType=movie');
  });

  it('returns structured MCP errors for unknown tools and JSON-RPC -32601 for unknown methods', async () => {
    const unknownTool = await processJsonRpcRequest({
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} },
    });
    expect((unknownTool?.result as { isError: boolean }).isError).toBe(true);
    expect(
      (unknownTool?.result as { content: Array<{ text: string }> }).content[0].text
    ).toContain('Unknown MCP tool');

    const unknownMethod = await processJsonRpcRequest({
      jsonrpc: '2.0',
      id: 31,
      method: 'resources/unknown',
    });
    expect((unknownMethod?.error as { code: number }).code).toBe(-32601);

    // Notifications without id produce no response
    const notif = await processJsonRpcRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notif).toBeNull();

    // Unsupported initialize protocolVersion falls back to 2025-03-26
    const fallbackInit = await processJsonRpcRequest({
      jsonrpc: '2.0',
      id: 32,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    });
    expect((fallbackInit?.result as { protocolVersion: string }).protocolVersion).toBe('2025-03-26');
  });
});
