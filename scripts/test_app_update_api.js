const assert = require('assert');
const { Readable } = require('stream');
const { Writable } = require('stream');
const {
  parseSemanticVersion,
  selectApkAsset,
  selectReleaseAsset,
  createGetLatestReleaseHandler,
  createDownloadAssetHandler,
} = require('../controllers/appUpdateController');

function createMockRes() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _encoding, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  res.statusCode = 200;
  res.headers = {};
  res.jsonBody = null;
  res.headersSent = false;
  res.status = function (code) {
    this.statusCode = code;
    return this;
  };
  res.setHeader = function (name, val) {
    this.headers[name.toLowerCase()] = val;
  };
  res.json = function (payload) {
    this.headersSent = true;
    this.jsonBody = payload;
    this.end();
    return this;
  };
  res.getBodyBuffer = () => Buffer.concat(chunks);
  return res;
}

async function runTests() {
  console.log('--- Testing GitHub App Update Backend Proxy ---');

  // 1. Semantic version tag parsing
  assert.deepStrictEqual(parseSemanticVersion('v1.2.3'), {
    major: 1,
    minor: 2,
    patch: 3,
    preRelease: '',
    build: '',
    buildCode: null,
    normalized: '1.2.3',
  });
  assert.strictEqual(parseSemanticVersion('version-1.1').normalized, '1.1.0');
  assert.strictEqual(parseSemanticVersion('pos-v2.0.1+42').buildCode, 42);
  assert.strictEqual(parseSemanticVersion('v1.0.0-beta.2').normalized, '1.0.0-beta.2');
  assert.strictEqual(parseSemanticVersion('invalid-tag'), null);
  assert.strictEqual(parseSemanticVersion('v1'), null);
  assert.strictEqual(parseSemanticVersion(''), null);
  console.log('✅ 1. Semantic version tag parsing passed');

  // 2. APK asset selection
  assert.strictEqual(selectApkAsset([]), null);
  assert.strictEqual(
    selectApkAsset([{ id: 1, name: 'source.zip', browser_download_url: 'https://example.com/a.zip' }]),
    null
  );
  const pickedPos = selectApkAsset(
    [
      { id: 10, name: 'iq-subterminal-v1.1.0.apk', browser_download_url: 'https://github.com/s.apk' },
      { id: 11, name: 'iq-pos-v1.1.0.apk', browser_download_url: 'https://github.com/p.apk' },
    ],
    'pos'
  );
  assert.strictEqual(pickedPos.id, 11);
  const pickedWin = selectReleaseAsset(
    [
      { id: 20, name: 'iq-pos-v1.1.0.apk', browser_download_url: 'https://github.com/p.apk' },
      { id: 21, name: 'iq-pos-windows-v1.1.0.zip', browser_download_url: 'https://github.com/w.zip' },
      { id: 22, name: 'iq-pos-windows-setup-v1.1.0.exe', browser_download_url: 'https://github.com/w.exe' },
    ],
    { platform: 'windows', appTarget: 'pos' }
  );
  assert.strictEqual(pickedWin.id, 22);
  console.log('✅ 2. APK & Windows installer asset selection passed');

  const prevToken = process.env.GITHUB_TOKEN;
  try {
    // 3. Valid latest release with GITHUB_TOKEN
    process.env.GITHUB_TOKEN = 'ghp_test_server_secret';
    let seenAuth = '';
    let seenUrl = '';
    const okHandler = createGetLatestReleaseHandler({
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenAuth = init.headers.Authorization || '';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: 'v1.1.0',
            name: 'Release 1.1.0',
            body: 'Bug fixes & faster checkout',
            draft: false,
            prerelease: false,
            published_at: '2026-12-04T00:00:00Z',
            assets: [
              {
                id: 9001,
                name: 'app-release.apk',
                size: 25165824,
                content_type: 'application/vnd.android.package-archive',
                browser_download_url:
                  'https://github.com/iq-pos/iq-pos-app/releases/download/v1.1.0/app-release.apk',
              },
            ],
          }),
        };
      },
    });
    const okRes = createMockRes();
    await okHandler({ query: {} }, okRes);
    assert.strictEqual(okRes.statusCode, 200);
    assert.strictEqual(
      seenUrl,
      'https://api.github.com/repos/iq-pos/iq-pos-app/releases/latest'
    );
    assert.strictEqual(seenAuth, 'Bearer ghp_test_server_secret');
    assert.strictEqual(okRes.jsonBody.success, true);
    assert.strictEqual(okRes.jsonBody.tag_name, 'v1.1.0');
    assert.strictEqual(okRes.jsonBody.version, '1.1.0');
    assert.strictEqual(okRes.jsonBody.assets[0].proxy_download_path, '/api/app-update/download/9001');
    console.log('✅ 3. Authenticated GitHub release metadata fetch passed');

    // 4. Missing GITHUB_TOKEN on private repo -> 503 GITHUB_AUTH_REQUIRED
    delete process.env.GITHUB_TOKEN;
    const unauthHandler = createGetLatestReleaseHandler({
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        json: async () => ({ message: 'Not Found' }),
      }),
    });
    const unauthRes = createMockRes();
    await unauthHandler({ query: {} }, unauthRes);
    assert.strictEqual(unauthRes.statusCode, 503);
    assert.strictEqual(unauthRes.jsonBody.code, 'GITHUB_AUTH_REQUIRED');
    console.log('✅ 4. Private repo missing token handling passed');

    // 4b. Public repo with no published releases yet -> 404 RELEASE_NOT_FOUND
    const publicEmptyHandler = createGetLatestReleaseHandler({
      fetchImpl: async (url) => {
        if (url.endsWith('/releases/latest')) {
          return {
            ok: false,
            status: 404,
            json: async () => ({ message: 'Not Found' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ full_name: 'iq-pos/iq-pos-app', private: false }),
        };
      },
    });
    const publicEmptyRes = createMockRes();
    await publicEmptyHandler({ query: {} }, publicEmptyRes);
    assert.strictEqual(publicEmptyRes.statusCode, 404);
    assert.strictEqual(publicEmptyRes.jsonBody.code, 'RELEASE_NOT_FOUND');
    console.log('✅ 4b. Public repo empty releases handling passed');

    // 5. No APK asset on release -> 422 NO_APK_ASSET
    process.env.GITHUB_TOKEN = 'ghp_test_server_secret';
    const noApkHandler = createGetLatestReleaseHandler({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v1.2.0',
          assets: [],
        }),
      }),
    });
    const noApkRes = createMockRes();
    await noApkHandler({ query: {} }, noApkRes);
    assert.strictEqual(noApkRes.statusCode, 422);
    assert.strictEqual(noApkRes.jsonBody.code, 'NO_APK_ASSET');
    console.log('✅ 5. Missing APK asset validation passed');

    // 6. Invalid release tag -> 422 INVALID_RELEASE_INFO
    const badTagHandler = createGetLatestReleaseHandler({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'nightly-snapshot',
          assets: [{ id: 1, name: 'app.apk', browser_download_url: 'https://x/app.apk' }],
        }),
      }),
    });
    const badTagRes = createMockRes();
    await badTagHandler({ query: {} }, badTagRes);
    assert.strictEqual(badTagRes.statusCode, 422);
    assert.strictEqual(badTagRes.jsonBody.code, 'INVALID_RELEASE_INFO');
    console.log('✅ 6. Invalid release tag validation passed');

    // 7. Network unreachable -> 502 GITHUB_UNREACHABLE
    const netErrHandler = createGetLatestReleaseHandler({
      fetchImpl: async () => {
        throw new Error('ENOTFOUND api.github.com');
      },
    });
    const netErrRes = createMockRes();
    await netErrHandler({ query: {} }, netErrRes);
    assert.strictEqual(netErrRes.statusCode, 502);
    assert.strictEqual(netErrRes.jsonBody.code, 'GITHUB_UNREACHABLE');
    console.log('✅ 7. Network error handling passed');

    // 8. Private APK redirect download strips Authorization header on S3 redirect
    const hops = [];
    const apkBytes = Buffer.from('PK-FAKE-APK-BYTES-1234567890');
    const dlHandler = createDownloadAssetHandler({
      fetchImpl: async (url, init) => {
        hops.push({ url, auth: init.headers.Authorization || null, accept: init.headers.Accept });
        if (url.includes('api.github.com')) {
          return {
            ok: false,
            status: 302,
            headers: new Map([['location', 'https://objects.githubusercontent.com/signed-apk']]),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-length', String(apkBytes.length)]]),
          body: Readable.from([apkBytes]),
        };
      },
    });

    const dlRes = createMockRes();
    await new Promise((resolve, reject) => {
      dlRes.on('finish', resolve);
      dlRes.on('error', reject);
      dlHandler({ params: { assetId: '9001' } }, dlRes);
    });

    assert.strictEqual(hops.length, 2);
    assert.strictEqual(hops[0].auth, 'Bearer ghp_test_server_secret');
    assert.strictEqual(hops[1].auth, null, 'Authorization must be stripped on signed storage redirect');
    assert.strictEqual(dlRes.statusCode, 200);
    assert.strictEqual(dlRes.headers['content-length'], String(apkBytes.length));
    assert.strictEqual(dlRes.getBodyBuffer().toString(), apkBytes.toString());
    console.log('✅ 8. Private APK asset streaming & redirect security passed');

    // 9. Windows platform release lookup & installer streaming
    const winHandler = createGetLatestReleaseHandler({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v1.1.0',
          name: 'Release 1.1.0',
          draft: false,
          prerelease: false,
          assets: [
            {
              id: 9001,
              name: 'iq-pos-v1.1.0.apk',
              size: 1000,
              browser_download_url: 'https://github.com/iq-pos/iq-pos-app/releases/download/v1.1.0/iq-pos-v1.1.0.apk',
            },
            {
              id: 9002,
              name: 'iq-pos-windows-v1.1.0.zip',
              size: 2000,
              browser_download_url: 'https://github.com/iq-pos/iq-pos-app/releases/download/v1.1.0/iq-pos-windows-v1.1.0.zip',
            },
            {
              id: 9003,
              name: 'iq-pos-windows-setup-v1.1.0.exe',
              size: 3000,
              browser_download_url: 'https://github.com/iq-pos/iq-pos-app/releases/download/v1.1.0/iq-pos-windows-setup-v1.1.0.exe',
            },
          ],
        }),
      }),
    });
    const winRes = createMockRes();
    await winHandler({ query: { platform: 'windows' } }, winRes);
    assert.strictEqual(winRes.statusCode, 200);
    assert.strictEqual(winRes.jsonBody.platform, 'windows');
    assert.strictEqual(winRes.jsonBody.assets[0].id, 9003);
    assert.strictEqual(
      winRes.jsonBody.assets[0].proxy_download_path,
      '/api/app-update/download/9003?platform=windows'
    );

    const winDlRes = createMockRes();
    await new Promise((resolve, reject) => {
      winDlRes.on('finish', resolve);
      winDlRes.on('error', reject);
      dlHandler({ params: { assetId: '9003' }, query: { platform: 'windows' } }, winDlRes);
    });
    assert.strictEqual(winDlRes.statusCode, 200);
    assert.strictEqual(winDlRes.headers['content-type'], 'application/octet-stream');
    assert.ok(winDlRes.headers['content-disposition'].includes('.exe'));
    console.log('✅ 9. Windows installer release lookup & streaming passed');
  } finally {
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevToken;
  }

  console.log('\n🎉 ALL APP UPDATE BACKEND PROXY TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
