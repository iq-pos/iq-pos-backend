const { Readable } = require('stream');

const DEFAULT_GITHUB_OWNER = 'iq-pos';
const DEFAULT_GITHUB_REPO = 'iq-pos-app';

function getGitHubRepoConfig() {
  const owner = (process.env.GITHUB_UPDATE_OWNER || DEFAULT_GITHUB_OWNER).trim();
  const repo = (process.env.GITHUB_UPDATE_REPO || DEFAULT_GITHUB_REPO).trim();
  const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  return { owner, repo, token };
}

/**
 * Parses a tag name like `v1.2.3`, `version-1.1`, `1.2.3+4`, or `pos-v1.2.3-beta.1`
 * into normalized semantic version parts, or returns `null` if invalid.
 */
function parseSemanticVersion(rawTag) {
  if (typeof rawTag !== 'string') return null;
  const trimmed = rawTag.trim();
  if (!trimmed) return null;

  // Strip common leading prefixes (`v`, `version-`, `release-`, `pos-v`) and
  // normalize 2-part versions (`1.1` -> `1.1.0`).
  const match = trimmed.match(
    /^[a-zA-Z_-]*v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/
  );
  if (!match) return null;

  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  const preRelease = match[4] || '';
  const build = match[5] || '';
  const buildNumMatch = build.match(/^\d+$/) ? Number.parseInt(build, 10) : null;

  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }

  return {
    major,
    minor,
    patch,
    preRelease,
    build,
    buildCode: buildNumMatch,
    normalized: `${major}.${minor}.${patch}${preRelease ? `-${preRelease}` : ''}`,
  };
}

function normalizePlatform(rawPlatform) {
  const value = String(rawPlatform || 'android').trim().toLowerCase();
  if (value === 'windows' || value === 'win' || value === 'win32' || value === 'win64') {
    return 'windows';
  }
  return 'android';
}

/**
 * Selects the installable release asset from a GitHub release's `assets` list
 * for the requested platform (`android` -> `.apk`, `windows` -> `.exe` / `.msix`).
 * When multiple assets match, prefers an asset matching `appTarget` (default `pos`).
 */
function selectReleaseAsset(assets, { platform = 'android', appTarget = 'pos' } = {}) {
  if (!Array.isArray(assets) || assets.length === 0) return null;

  const targetPlatform = normalizePlatform(platform);
  const validAssets = assets.filter((asset) => {
    if (!asset || typeof asset !== 'object') return false;
    const name = String(asset.name || '').trim().toLowerCase();
    const url = String(asset.browser_download_url || '').trim();
    const state = String(asset.state || 'uploaded').trim().toLowerCase();
    if (url.length === 0 || state === 'starter') return false;
    if (targetPlatform === 'windows') {
      return name.endsWith('.exe') || name.endsWith('.msix');
    }
    return name.endsWith('.apk');
  });

  if (validAssets.length === 0) return null;

  const target = String(appTarget || 'pos').trim().toLowerCase();
  const targetFiltered = validAssets.filter((asset) => {
    const name = String(asset.name || '').toLowerCase();
    if (target === 'subterminal') {
      return name.includes('subterminal') || name.includes('waiter');
    }
    return !name.includes('subterminal');
  });
  const pool = targetFiltered.length > 0 ? targetFiltered : validAssets;

  if (targetPlatform === 'windows') {
    const setupExe = pool.find((asset) => {
      const name = String(asset.name || '').toLowerCase();
      return name.endsWith('.exe') && name.includes('setup');
    });
    if (setupExe) return setupExe;

    const anyExe = pool.find((asset) => String(asset.name || '').toLowerCase().endsWith('.exe'));
    if (anyExe) return anyExe;
  }

  return pool[0];
}

/**
 * Selects the Android `.apk` asset from a GitHub release's `assets` list.
 * When multiple APKs are present, prefers an asset matching `appTarget` (default `pos`).
 */
function selectApkAsset(assets, appTarget = 'pos') {
  return selectReleaseAsset(assets, { platform: 'android', appTarget });
}

function buildGitHubHeaders(token, accept = 'application/vnd.github+json') {
  const headers = {
    Accept: accept,
    'User-Agent': 'IQ-Restaurant-POS-Updater/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Builds the latest-release handler with injectable `fetchImpl` for unit tests.
 */
function createGetLatestReleaseHandler({ fetchImpl = globalThis.fetch } = {}) {
  return async function getLatestRelease(req, res) {
    const { owner, repo, token } = getGitHubRepoConfig();
    const githubApiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;

    let response;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        response = await fetchImpl(githubApiUrl, {
          method: 'GET',
          headers: buildGitHubHeaders(token),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      return res.status(502).json({
        success: false,
        code: 'GITHUB_UNREACHABLE',
        message: 'Unable to reach GitHub Releases API.',
        detail: error?.message || String(error),
      });
    }

    if (!response.ok) {
      let ghMessage = `GitHub API returned HTTP ${response.status}.`;
      try {
        const errBody = await response.json();
        if (errBody && errBody.message) {
          ghMessage = String(errBody.message);
        }
      } catch (_) {}

      // GitHub returns 404 for private repos without a token, AND for public repos
      // that have no published releases yet. Probe the repo endpoint when !token
      // on 404 so public repos with 0 releases return RELEASE_NOT_FOUND cleanly.
      if (!token && response.status === 404) {
        let isPublicRepo = false;
        try {
          const repoMetaUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
          const repoRes = await fetchImpl(repoMetaUrl, {
            method: 'GET',
            headers: buildGitHubHeaders(''),
          });
          isPublicRepo = Boolean(repoRes && repoRes.ok);
        } catch (_) {}

        if (!isPublicRepo) {
          return res.status(503).json({
            success: false,
            code: 'GITHUB_AUTH_REQUIRED',
            message:
              'Private repository access requires GITHUB_TOKEN to be configured on the backend server.',
          });
        }
      } else if (!token && (response.status === 401 || response.status === 403)) {
        return res.status(503).json({
          success: false,
          code: 'GITHUB_AUTH_REQUIRED',
          message:
            'Private repository access requires GITHUB_TOKEN to be configured on the backend server.',
        });
      }

      if (token && (response.status === 401 || response.status === 403)) {
        return res.status(502).json({
          success: false,
          code: 'GITHUB_AUTH_FAILED',
          message: `GitHub authentication failed (${response.status}): ${ghMessage}`,
        });
      }

      if (response.status === 404) {
        return res.status(404).json({
          success: false,
          code: 'RELEASE_NOT_FOUND',
          message: 'No published GitHub release was found.',
        });
      }

      return res.status(502).json({
        success: false,
        code: 'GITHUB_API_ERROR',
        message: ghMessage,
      });
    }

    let release;
    try {
      release = await response.json();
    } catch (_) {
      return res.status(502).json({
        success: false,
        code: 'INVALID_RELEASE_INFO',
        message: 'Received malformed release metadata from GitHub.',
      });
    }

    if (!release || typeof release !== 'object' || release.draft === true) {
      return res.status(422).json({
        success: false,
        code: 'INVALID_RELEASE_INFO',
        message: 'GitHub release metadata is incomplete or unpublished.',
      });
    }

    const tagName = String(release.tag_name || '').trim();
    const semver = parseSemanticVersion(tagName);
    if (!semver) {
      return res.status(422).json({
        success: false,
        code: 'INVALID_RELEASE_INFO',
        message: `Invalid semantic version tag in latest release: "${tagName || 'empty'}".`,
      });
    }

    const platform = normalizePlatform(req.query?.platform);
    const appTarget = req.query?.app ? String(req.query.app) : 'pos';
    const releaseAsset = selectReleaseAsset(release.assets, { platform, appTarget });
    if (!releaseAsset || !releaseAsset.id) {
      return res.status(422).json({
        success: false,
        code: platform === 'windows' ? 'NO_INSTALLER_ASSET' : 'NO_APK_ASSET',
        message:
          platform === 'windows'
            ? `Release ${tagName} does not contain an installable Windows installer (.exe/.msix) asset.`
            : `Release ${tagName} does not contain an installable APK asset.`,
        tag_name: tagName,
        version: semver.normalized,
        platform,
      });
    }

    const proxySuffix = platform === 'windows' ? '?platform=windows' : '';
    const defaultContentType =
      platform === 'windows'
        ? 'application/octet-stream'
        : 'application/vnd.android.package-archive';

    return res.status(200).json({
      success: true,
      platform,
      tag_name: tagName,
      version: semver.normalized,
      build_code: semver.buildCode,
      release_name: release.name ? String(release.name) : tagName,
      release_notes: release.body ? String(release.body) : '',
      published_at: release.published_at || null,
      prerelease: Boolean(release.prerelease),
      assets: [
        {
          id: releaseAsset.id,
          name: String(releaseAsset.name),
          size: Number(releaseAsset.size) || 0,
          content_type: releaseAsset.content_type || defaultContentType,
          browser_download_url: String(releaseAsset.browser_download_url),
          proxy_download_path: `/api/app-update/download/${releaseAsset.id}${proxySuffix}`,
        },
      ],
    });
  };
}

/**
 * Streams a GitHub release asset APK securely using server-side `GITHUB_TOKEN`,
 * handling GitHub's pre-signed S3 redirect without leaking the GitHub token to S3.
 */
function createDownloadAssetHandler({ fetchImpl = globalThis.fetch } = {}) {
  return async function downloadReleaseAsset(req, res) {
    const rawAssetId = String(req.params?.assetId || req.query?.asset_id || '').trim();
    if (!/^\d+$/.test(rawAssetId)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_ASSET_ID',
        message: 'A numeric GitHub release asset ID is required.',
      });
    }

    const { owner, repo, token } = getGitHubRepoConfig();
    const assetApiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/assets/${rawAssetId}`;

    let currentUrl = assetApiUrl;
    let upstreamRes;

    try {
      // Follow at most 5 redirects manually so Authorization is sent only to api.github.com
      // and stripped before hitting GitHub's pre-signed object storage URL.
      for (let hop = 0; hop < 5; hop++) {
        const parsed = new URL(currentUrl);
        const sendAuth = Boolean(token) && parsed.hostname === 'api.github.com';
        const headers = buildGitHubHeaders(
          sendAuth ? token : '',
          'application/octet-stream'
        );

        upstreamRes = await fetchImpl(currentUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
        });

        if ([301, 302, 303, 307, 308].includes(upstreamRes.status)) {
          const location = upstreamRes.headers.get('location');
          if (!location) break;
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
        break;
      }
    } catch (error) {
      return res.status(502).json({
        success: false,
        code: 'APK_DOWNLOAD_FAILED',
        message: 'Failed to reach GitHub while downloading the APK asset.',
        detail: error?.message || String(error),
      });
    }

    if (!upstreamRes || !upstreamRes.ok || !upstreamRes.body) {
      const status = upstreamRes ? upstreamRes.status : 502;
      if (!token && (status === 401 || status === 403 || status === 404)) {
        return res.status(503).json({
          success: false,
          code: 'GITHUB_AUTH_REQUIRED',
          message:
            'Private APK download requires GITHUB_TOKEN to be configured on the backend server.',
        });
      }
      return res.status(status === 404 ? 404 : 502).json({
        success: false,
        code: 'APK_DOWNLOAD_FAILED',
        message: `Unable to download APK asset from GitHub (HTTP ${status}).`,
      });
    }

    const platform = normalizePlatform(req.query?.platform);
    const contentLength = upstreamRes.headers.get('content-length');
    const contentDisposition = upstreamRes.headers.get('content-disposition');
    const isWindowsInstaller =
      platform === 'windows' ||
      Boolean(contentDisposition && /\.(exe|msix)\b/i.test(contentDisposition));

    res.status(200);
    res.setHeader(
      'Content-Type',
      isWindowsInstaller
        ? 'application/octet-stream'
        : 'application/vnd.android.package-archive'
    );
    if (contentLength) {
      res.setHeader('Content-Length', contentLength);
    }
    res.setHeader(
      'Content-Disposition',
      contentDisposition ||
        `attachment; filename="iq-pos-update-${rawAssetId}.${isWindowsInstaller ? 'exe' : 'apk'}"`
    );

    const nodeStream =
      typeof upstreamRes.body.pipe === 'function'
        ? upstreamRes.body
        : Readable.fromWeb(upstreamRes.body);

    nodeStream.on('error', (err) => {
      console.error('downloadReleaseAsset stream error:', err);
      if (!res.headersSent) {
        res.status(502).json({
          success: false,
          code: 'APK_DOWNLOAD_FAILED',
          message: 'Stream interrupted while downloading APK.',
        });
      } else {
        res.destroy(err);
      }
    });

    nodeStream.pipe(res);
  };
}

module.exports = {
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REPO,
  normalizePlatform,
  parseSemanticVersion,
  selectApkAsset,
  selectReleaseAsset,
  createGetLatestReleaseHandler,
  createDownloadAssetHandler,
  getLatestRelease: createGetLatestReleaseHandler(),
  downloadReleaseAsset: createDownloadAssetHandler(),
};
