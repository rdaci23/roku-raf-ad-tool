import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildLlmsTxt, buildOpenApiSpec } from '../src/server/aiDocs.js';
import { GoogleDaiEmulator } from '../src/server/daiEmulator.js';
import { LiveHlsEngine, buildScte35SpliceInsertBase64 } from '../src/server/liveHlsEngine.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_ENTRY = join(ROOT, 'src', 'cli', 'index.ts');

function runCli(args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', CLI_ENTRY, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 10000,
  });
}

describe('AI Discovery Docs, Live HLS Engine, Google DAI Live Emulator & CLI', () => {
  it('generates llms.txt and OpenAPI 3.1 spec with core endpoints', () => {
    const base = 'http://192.0.2.10:4321';
    const llms = buildLlmsTxt(base);
    expect(llms).toContain(`Base URL: ${base}`);
    expect(llms).toContain('roku-raf-mcp');
    expect(llms).toContain('/api/ssai/bridge-metadata');

    const spec = buildOpenApiSpec(base);
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.servers[0].url).toBe(base);
    expect(spec.paths['/api/validate']).toBeDefined();
    expect(spec.paths['/api/scan-repo']).toBeDefined();
    expect(spec.paths['/api/chaos']).toBeDefined();
  });

  it('builds SCTE-35 splice_insert base64, live sliding HLS playlist with CUE-OUT/CUE-IN, and Google DAI Live streams', () => {
    const b64 = buildScte35SpliceInsertBase64(1001, 15);
    const decoded = Buffer.from(b64, 'base64');
    expect(decoded).toHaveLength(20);
    expect(decoded[0]).toBe(0xfc);
    expect(decoded[11]).toBe(0x05);
    expect(decoded.readUInt32BE(12)).toBe(1001);
    expect(decoded.readUInt32BE(16)).toBe(15 * 90000);

    const liveEngine = new LiveHlsEngine();
    const now = Date.now();
    const cue = liveEngine.cueAdBreak({
      sessionId: 'live-unit',
      durationSec: 10,
      leadSegments: 1,
      nowMs: now,
    });
    expect(cue.durationSec).toBe(10);
    expect(cue.segmentSpan).toBe(2);

    const master = liveEngine.buildMasterPlaylist('http://192.0.2.10:4321', 'live-unit');
    expect(master).toContain('#EXT-X-STREAM-INF');
    expect(master).toContain('/mock/live/playlist.m3u8?session=live-unit');

    const playlist = liveEngine.buildLiveSlidingPlaylist('http://192.0.2.10:4321', 'live-unit', now);
    expect(playlist).toContain('#EXT-X-CUE-OUT:DURATION=10.0');
    expect(playlist).toContain('#EXT-X-OATCLS-SCTE35:');
    expect(playlist).toContain('#EXT-X-DATERANGE:ID="live-cue-');
    expect(playlist).toContain('#EXT-X-DISCONTINUITY');
    expect(playlist).toContain('#EXT-X-CUE-IN');

    // Google DAI Live emulator auto-cues a break and serves metadata
    const dai = new GoogleDaiEmulator(liveEngine);
    const liveStream = dai.createLiveStream({
      baseUrl: 'http://192.0.2.10:4321',
      sessionId: 'dai-live-unit',
      assetKey: 'sN_IYUG8STe1ZzhIIE_ksA',
      params: { idtype: 'rida' },
    });
    expect(liveStream.stream_id).toContain('dai-live-');
    expect(liveStream.stream_manifest).toContain('/mock/live/master.m3u8');
    expect(liveStream.ad_pods.length).toBeGreaterThanOrEqual(1);

    const meta = dai.getStreamMetadata(liveStream.stream_id, 'http://192.0.2.10:4321');
    expect(meta?.type).toBe('live');
    expect(meta?.ad_pods.length).toBeGreaterThanOrEqual(1);
    expect(dai.getStreamMetadata('missing-id', 'http://192.0.2.10:4321')).toBeNull();
  });

  it('runs core raf CLI commands in --json mode cleanly', () => {
    const helpRes = runCli(['help']);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('Roku RAF Ad Tool CLI');

    const scanRes = runCli(['scan-repo', join(ROOT, 'roku-channel'), '--json']);
    expect(scanRes.status).toBe(0);
    const scanJson = JSON.parse(scanRes.stdout);
    expect(scanJson.rafReady).toBe(true);
    expect(scanJson.score).toBe(100);

    const auditRes = runCli([
      'audit-url',
      'https://pubads.g.doubleclick.net/gampad/ads?iu=/123/roku&rdid=ROKU_ADS_TRACKING_ID&idtype=rida&is_lat=ROKU_ADS_LIMIT_TRACKING&correlator=ROKU_ADS_CACHE_BUSTER&us_privacy=1YNN',
      '--json',
    ]);
    expect(auditRes.status).toBe(0);
    expect(JSON.parse(auditRes.stdout).score).toBe(100);

    const brsRes = runCli(['brs', '--mode', 'csai', '--url', 'https://ads.example.com/tag.xml']);
    expect(brsRes.status).toBe(0);
    expect(brsRes.stdout).toContain('Library "Roku_Ads.brs"');
    expect(brsRes.stdout).toContain('https://ads.example.com/tag.xml');

    const harRes = runCli(['har', join(ROOT, 'samples', 'public-gam-roku-capture.har'), '--json']);
    expect(harRes.status).toBe(0);
    expect(JSON.parse(harRes.stdout).source).toBe('har_import');
  });
});
