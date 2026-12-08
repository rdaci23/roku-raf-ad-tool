import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BeaconStore } from '../src/server/beaconStore.js';
import {
  RokuDebugConsoleBridge,
  captureRokuScreenshot,
  launchTagOnRoku,
  queryRokuDeviceInfo,
  queryRokuInstalledDevApp,
  queryRokuMediaPlayer,
  queryRokuPerformance8080,
  sendRokuKeypress,
  sideloadChannelToRoku,
} from '../src/server/rokuBridge.js';

describe('Roku Device Bridge (ECP, HTTP Digest Sideload/Screenshot, :8080 & :8085)', () => {
  let ecpServer: http.Server;
  let devServer: http.Server;
  let consoleServer: net.Server;

  let ecpPort = 0;
  let devPort = 0;
  let consolePort = 0;

  const savedEnv = {
    ROKU_ECP_PORT: process.env.ROKU_ECP_PORT,
    ROKU_DEV_PORT: process.env.ROKU_DEV_PORT,
    ROKU_DEBUG_PORT: process.env.ROKU_DEBUG_PORT,
    ROKU_CONSOLE_PORT: process.env.ROKU_CONSOLE_PORT,
  };

  let ecpFailNext = false;
  let devForceNotInstalledOnce = false;
  let devOmitScreenshot = false;
  let consoleSockets: net.Socket[] = [];
  const receivedEcpUrls: string[] = [];

  beforeAll(async () => {
    ecpServer = http.createServer((req, res) => {
      const url = req.url || '/';
      receivedEcpUrls.push(`${req.method} ${url}`);

      if (ecpFailNext) {
        ecpFailNext = false;
        res.writeHead(500);
        res.end('Internal Error');
        return;
      }

      if (url === '/query/device-info') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(`<device-info>
          <user-device-name>Office Roku Stick</user-device-name>
          <model-name>Roku Streaming Stick 4K</model-name>
          <model-number>3820X</model-number>
          <serial-number>S00TEST99</serial-number>
          <software-version>16.0</software-version>
          <software-build>1001</software-build>
          <developer-enabled>true</developer-enabled>
        </device-info>`);
        return;
      }

      if (url === '/query/media-player') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(`<player state="play" is_live="true">
          <plugin id="dev" name="Roku RAF Ad Tool" />
          <position>12500 ms</position>
          <duration>30000 ms</duration>
        </player>`);
        return;
      }

      if (url === '/query/apps') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end('<apps><app id="dev" version="2.0.0">Roku RAF Ad Tool Harness</app></apps>');
        return;
      }

      if (url === '/query/active-app') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end('<active-app><app id="dev">Roku RAF Ad Tool Harness</app></active-app>');
        return;
      }

      if (url.startsWith('/keypress/') || url.startsWith('/launch/') || url.startsWith('/input')) {
        res.writeHead(200);
        res.end('OK');
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise<void>((resolve) => {
      ecpServer.listen(0, '127.0.0.1', () => {
        ecpPort = (ecpServer.address() as AddressInfo).port;
        resolve();
      });
    });

    devServer = http.createServer((req, res) => {
      const auth = req.headers.authorization || '';
      if (!auth.startsWith('Digest ')) {
        res.writeHead(401, {
          'WWW-Authenticate': 'Digest realm="rokudev", nonce="n12345", qop="auth", opaque="op1"',
        });
        res.end('Unauthorized');
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');

        if (req.url === '/plugin_install' && req.method === 'POST') {
          if (devForceNotInstalledOnce && bodyStr.includes('Replace')) {
            devForceNotInstalledOnce = false;
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<font color="red">Application is not installed.</font>');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<script>Roku.Message.content("Install Success.")</script>');
          return;
        }

        if (req.url === '/plugin_inspect' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          if (devOmitScreenshot) {
            devOmitScreenshot = false;
            res.end('<html><body>No screenshot available</body></html>');
          } else {
            res.end('<html><body><img src="pkgs/dev.png" /></body></html>');
          }
          return;
        }

        if (req.url === '/pkgs/dev.png') {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
          return;
        }

        res.writeHead(404);
        res.end('Not found');
      });
    });

    await new Promise<void>((resolve) => {
      devServer.listen(0, '127.0.0.1', () => {
        devPort = (devServer.address() as AddressInfo).port;
        resolve();
      });
    });

    consoleServer = net.createServer((sock) => {
      consoleSockets.push(sock);
      sock.write('BrightScript Debugger\r\n');
      sock.write('[RAF] Initializing Roku_Ads\r\n');
      sock.write('[RAF-HARNESS] [12:00:01] RAF_Impression: adIndex=1\r\n');
      sock.write('[RAF-HARNESS] [12:00:02] RAF_Start: adIndex=1\r\n');
      sock.write('[RAF-HARNESS] [12:00:10] RAF_Complete: adIndex=1\r\n');
    });

    await new Promise<void>((resolve) => {
      consoleServer.listen(0, '127.0.0.1', () => {
        consolePort = (consoleServer.address() as AddressInfo).port;
        resolve();
      });
    });

    process.env.ROKU_ECP_PORT = String(ecpPort);
    process.env.ROKU_DEV_PORT = String(devPort);
    process.env.ROKU_CONSOLE_PORT = String(consolePort);
  });

  afterEach(() => {
    process.env.ROKU_ECP_PORT = String(ecpPort);
    process.env.ROKU_DEV_PORT = String(devPort);
    process.env.ROKU_CONSOLE_PORT = String(consolePort);
  });

  afterAll(async () => {
    for (const s of consoleSockets) s.destroy();
    await Promise.all([
      new Promise<void>((resolve) => ecpServer.close(() => resolve())),
      new Promise<void>((resolve) => devServer.close(() => resolve())),
      new Promise<void>((resolve) => consoleServer.close(() => resolve())),
    ]);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('queries device info, media player, installed dev app, and handles ECP failures', async () => {
    const info = await queryRokuDeviceInfo('127.0.0.1');
    expect(info.reachable).toBe(true);
    expect(info.friendlyName).toBe('Office Roku Stick');
    expect(info.developerEnabled).toBe(true);

    ecpFailNext = true;
    const errInfo = await queryRokuDeviceInfo('127.0.0.1');
    expect(errInfo.reachable).toBe(false);
    expect(errInfo.error).toContain('HTTP 500');

    const player = await queryRokuMediaPlayer('127.0.0.1');
    expect(player.state).toBe('play');
    expect(player.isLive).toBe(true);
    expect(player.pluginId).toBe('dev');

    const devApp = await queryRokuInstalledDevApp('127.0.0.1');
    expect(devApp.hasDevApp).toBe(true);
    expect(devApp.isOurHarness).toBe(true);
    expect(devApp.devAppVersion).toBe('2.0.0');

    await expect(sendRokuKeypress('127.0.0.1', 'Home')).resolves.toBeUndefined();
    ecpFailNext = true;
    await expect(sendRokuKeypress('127.0.0.1', 'Back')).rejects.toThrow('HTTP 500');
  });

  it('launches ad tags on Roku with all RAF prefs in both cold /launch and warm /input modes', async () => {
    const cold = await launchTagOnRoku(
      {
        ip: '127.0.0.1',
        adTagUrl: 'http://192.0.2.10:4321/mock/vast/single-preroll.xml',
        contentUrl: 'http://192.0.2.10:4321/media/content-main.mp4',
        adMode: 'csai',
        sessionId: 'bridge-test',
        rafPrefs: {
          enableAdMeasurements: true,
          maxResolution: '1080p',
          useRokuAdsFallback: false,
          maxRequests: 5,
          contentId: 'ep-99',
          contentGenre: 'Comedy',
          contentLengthSec: 1800,
          showDebugHud: true,
          simulateLat: true,
        },
      },
      'http://192.0.2.10:4321'
    );
    expect(cold.status).toBe(200);
    expect(cold.endpoint).toContain('/launch/dev?');
    expect(cold.endpoint).toContain('simulateLat=1');
    expect(cold.endpoint).toContain('maxResolution=1080p');

    const warm = await launchTagOnRoku(
      {
        ip: '127.0.0.1',
        adTagUrl: 'http://192.0.2.10:4321/mock/ssai/stream.m3u8',
        ssaiMetaUrl: 'http://192.0.2.10:4321/mock/ssai/raf-metadata.json',
        adMode: 'ssai',
        sessionId: 'bridge-test',
        useInputIfRunning: true,
      },
      'http://192.0.2.10:4321'
    );
    expect(warm.status).toBe(200);
    expect(warm.endpoint).toContain('/input?');
    expect(warm.endpoint).toContain('ssaiMetaUrl=');
  });

  it('sideloads channel zip with Replace->Install fallback and captures PNG screenshots via HTTP Digest', async () => {
    devForceNotInstalledOnce = true;
    const sideloadRes = await sideloadChannelToRoku({
      ip: '127.0.0.1',
      password: 'secret',
      zipBuffer: Buffer.from('PK\x03\x04mock-zip'),
    });
    expect(sideloadRes.ok).toBe(true);
    expect(sideloadRes.message).toContain('Install Success.');

    const shot = await captureRokuScreenshot({
      ip: '127.0.0.1',
      password: 'secret',
      sessionId: 'shot-test',
    });
    expect(shot.mimeType).toBe('image/png');
    expect(shot.dataUrl.startsWith('data:image/png;base64,')).toBe(true);

    devOmitScreenshot = true;
    await expect(
      captureRokuScreenshot({ ip: '127.0.0.1', password: 'secret', sessionId: 'shot-fail' })
    ).rejects.toThrow('Roku did not return a screenshot image');
  });

  it('streams :8085 BrightScript console logs and synthesizes RAF callback beacons', async () => {
    const store = new BeaconStore();
    const bridge = new RokuDebugConsoleBridge(store);

    const conn = await bridge.connect('127.0.0.1', 'console-test');
    expect(conn.connected).toBe(true);
    expect(bridge.getStatus().connected).toBe(true);

    await new Promise((r) => setTimeout(r, 120));

    const events = store.getEvents('console-test');
    expect(events.some((e) => e.eventName === 'CONSOLE_CONNECTED')).toBe(true);
    expect(events.some((e) => e.eventName === 'RAF_DEBUG_LOG')).toBe(true);
    expect(events.some((e) => e.kind === 'impression' && e.eventName === 'impression')).toBe(true);
    expect(events.some((e) => e.kind === 'quartile' && e.eventName === 'start')).toBe(true);
    expect(events.some((e) => e.kind === 'quartile' && e.eventName === 'complete')).toBe(true);

    bridge.disconnect();
    expect(bridge.getStatus().connected).toBe(false);
  });

  it('reports unreachable cleanly when :8080 debug port refuses connections', async () => {
    process.env.ROKU_DEBUG_PORT = '1';
    const perf = await queryRokuPerformance8080('127.0.0.1', 500);
    expect(perf.reachable).toBe(false);
    expect(perf.error).toBeTruthy();
  });
});
