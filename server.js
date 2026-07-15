'use strict';

const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 8080;
const DEFAULT_MAX_FILE_SIZE = 512 * 1024 * 1024;
const FILE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PUBLIC_FILES = Object.freeze({
  '': { file: 'index.html', type: 'text/html; charset=utf-8' },
  'app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  'styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
});

function asInteger(value, fallback, label, { min = 0, allowZero = false } = {}) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  const parsed = Number(value);
  const lowerBound = allowZero ? 0 : Math.max(1, min);
  if (!Number.isSafeInteger(parsed) || parsed < lowerBound) {
    throw new Error(`${label} must be an integer of at least ${lowerBound}.`);
  }
  return parsed;
}

function getConfiguration(environment = process.env) {
  const maxMegabytes = asInteger(
    environment.MAX_FILE_SIZE_MB,
    DEFAULT_MAX_FILE_SIZE / (1024 * 1024),
    'MAX_FILE_SIZE_MB',
  );
  return {
    host: environment.HOST || DEFAULT_HOST,
    port: asInteger(environment.PORT, DEFAULT_PORT, 'PORT', { allowZero: true }),
    uploadDir: path.resolve(environment.UPLOAD_DIR || path.join(__dirname, 'uploads')),
    maxFileSize: maxMegabytes * 1024 * 1024,
  };
}

function setSecurityHeaders(response) {
  response.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "style-src 'self'",
    "script-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; '));
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function send(response, status, body = '', headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  response.writeHead(status, {
    'Content-Length': payload.length,
    ...headers,
  });
  response.end(payload);
}

function sendJson(response, status, body) {
  send(response, status, JSON.stringify(body), {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  });
}

function sendError(response, status, message) {
  sendJson(response, status, { error: message });
}

function sanitizeFileName(input) {
  let name = String(input || '')
    .normalize('NFC')
    .replace(/[\\/]/g, '_')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();

  if (!name || /^\.+$/.test(name)) {
    name = 'upload.bin';
  }

  const characters = Array.from(name);
  while (characters.length > 1 && Buffer.byteLength(characters.join(''), 'utf8') > 180) {
    characters.pop();
  }

  name = characters.join('');
  return name || 'upload.bin';
}

function safeContentType(value) {
  const contentType = String(value || 'application/octet-stream')
    .replace(/[\r\n]/g, '')
    .slice(0, 200);
  return contentType || 'application/octet-stream';
}

function contentDisposition(fileName) {
  const fallback = fileName
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    .slice(0, 160) || 'download';
  const encoded = encodeURIComponent(fileName).replace(/[!'()*]/g, (character) => (
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  ));

  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function parseRange(rangeHeader, size) {
  if (!rangeHeader) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2]) || size === 0) {
    return false;
  }

  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return false;
    }
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return false;
    }
  }

  if (start < 0 || end < start || start >= size) {
    return false;
  }

  return { start, end: Math.min(end, size - 1) };
}

function streamRequestToFile(request, destination, maxBytes) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(destination, { flags: 'wx' });
    let bytes = 0;
    let exceeded = false;
    let settled = false;

    const finish = (error, result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (error) {
        reject(error);
      } else {
        resolve(result);
      }
    };

    request.on('aborted', () => finish(new Error('Upload was interrupted.')));
    request.on('error', (error) => finish(error));
    output.on('error', (error) => finish(error));

    output.on('drain', () => {
      if (!exceeded) {
        request.resume();
      }
    });

    request.on('data', (chunk) => {
      if (exceeded || settled) {
        return;
      }

      bytes += chunk.length;
      if (bytes > maxBytes) {
        exceeded = true;
        request.pause();
        output.destroy();
        output.once('close', () => {
          finish(null, { bytes, tooLarge: true });
          request.resume();
        });
        return;
      }

      if (!output.write(chunk)) {
        request.pause();
      }
    });

    request.on('end', () => {
      if (!exceeded && !settled) {
        output.end();
      }
    });

    output.on('finish', () => finish(null, { bytes, tooLarge: false }));
  });
}

async function isRegularFile(filePath) {
  try {
    const stats = await fsp.lstat(filePath);
    return stats.isFile() && !stats.isSymbolicLink();
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function readMetadata(state, id) {
  if (!FILE_ID_PATTERN.test(id)) {
    return null;
  }

  const metadataPath = path.join(state.metadataDir, `${id}.json`);
  const dataPath = path.join(state.dataDir, id);
  if (!await isRegularFile(metadataPath) || !await isRegularFile(dataPath)) {
    return null;
  }

  try {
    const metadata = JSON.parse(await fsp.readFile(metadataPath, 'utf8'));
    const stats = await fsp.lstat(dataPath);
    if (
      metadata.id !== id
      || typeof metadata.name !== 'string'
      || typeof metadata.uploadedAt !== 'string'
    ) {
      return null;
    }

    return {
      id,
      name: sanitizeFileName(metadata.name),
      size: stats.size,
      uploadedAt: metadata.uploadedAt,
      contentType: safeContentType(metadata.contentType),
      dataPath,
      modifiedAt: stats.mtime,
    };
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function listFiles(state) {
  const entries = await fsp.readdir(state.metadataDir, { withFileTypes: true });
  const records = await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => readMetadata(state, entry.name.slice(0, -5))));

  return records
    .filter(Boolean)
    .map(({ id, name, size, uploadedAt }) => ({ id, name, size, uploadedAt }))
    .sort((left, right) => right.uploadedAt.localeCompare(left.uploadedAt));
}

async function handleUpload(request, response, requestUrl, state) {
  const rawName = requestUrl.searchParams.get('name');
  if (rawName === null) {
    request.resume();
    sendError(response, 400, 'A file name is required.');
    return;
  }

  const contentLengthHeader = request.headers['content-length'];
  if (contentLengthHeader !== undefined) {
    const contentLength = Number(contentLengthHeader);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      request.resume();
      sendError(response, 400, 'Invalid Content-Length header.');
      return;
    }
    if (contentLength > state.maxFileSize) {
      request.resume();
      sendError(response, 413, `This file is larger than the ${state.maxFileSizeMb} MB limit.`);
      return;
    }
  }

  const id = crypto.randomUUID();
  const name = sanitizeFileName(rawName);
  const temporaryDataPath = path.join(state.temporaryDir, `${id}.part`);
  const dataPath = path.join(state.dataDir, id);
  const temporaryMetadataPath = path.join(state.temporaryDir, `${id}.json.part`);
  const metadataPath = path.join(state.metadataDir, `${id}.json`);
  let dataCommitted = false;

  try {
    const result = await streamRequestToFile(request, temporaryDataPath, state.maxFileSize);
    if (result.tooLarge) {
      await fsp.rm(temporaryDataPath, { force: true });
      sendError(response, 413, `This file is larger than the ${state.maxFileSizeMb} MB limit.`);
      return;
    }

    const metadata = {
      id,
      name,
      size: result.bytes,
      uploadedAt: new Date().toISOString(),
      contentType: safeContentType(request.headers['content-type']),
    };

    await fsp.rename(temporaryDataPath, dataPath);
    dataCommitted = true;
    await fsp.writeFile(temporaryMetadataPath, `${JSON.stringify(metadata)}\n`, { flag: 'wx' });
    await fsp.rename(temporaryMetadataPath, metadataPath);

    sendJson(response, 201, {
      file: { id, name, size: result.bytes, uploadedAt: metadata.uploadedAt },
    });
  } catch (error) {
    await Promise.allSettled([
      fsp.rm(temporaryDataPath, { force: true }),
      fsp.rm(temporaryMetadataPath, { force: true }),
      dataCommitted ? fsp.rm(dataPath, { force: true }) : Promise.resolve(),
    ]);

    if (!response.headersSent && !response.destroyed) {
      const message = request.aborted ? 'Upload was interrupted.' : 'The upload could not be saved.';
      sendError(response, request.aborted ? 400 : 500, message);
    }
    if (!request.aborted) {
      console.error('Upload failed:', error);
    }
  }
}

async function handleDownload(request, response, id, state) {
  const metadata = await readMetadata(state, id);
  if (!metadata) {
    sendError(response, 404, 'File not found.');
    return;
  }

  const range = parseRange(request.headers.range, metadata.size);
  if (range === false) {
    response.setHeader('Content-Range', `bytes */${metadata.size}`);
    send(response, 416, 'Requested range is not available.', {
      'Content-Type': 'text/plain; charset=utf-8',
    });
    return;
  }

  const start = range ? range.start : 0;
  const end = range ? range.end : Math.max(0, metadata.size - 1);
  const contentLength = metadata.size === 0 ? 0 : end - start + 1;
  const headers = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': contentDisposition(metadata.name),
    'Content-Length': contentLength,
    'Content-Type': 'application/octet-stream',
    'Last-Modified': metadata.modifiedAt.toUTCString(),
  };

  if (range) {
    headers['Content-Range'] = `bytes ${start}-${end}/${metadata.size}`;
  }

  response.writeHead(range ? 206 : 200, headers);
  if (request.method === 'HEAD' || metadata.size === 0) {
    response.end();
    return;
  }

  const source = fs.createReadStream(metadata.dataPath, { start, end });
  source.on('error', () => response.destroy());
  source.pipe(response);
}

async function servePublicFile(response, descriptor) {
  const filePath = path.join(__dirname, 'public', descriptor.file);
  const body = await fsp.readFile(filePath);
  send(response, 200, body, {
    'Cache-Control': 'no-store',
    'Content-Type': descriptor.type,
  });
}

async function routeRequest(request, response, state) {
  setSecurityHeaders(response);

  let requestUrl;
  try {
    requestUrl = new URL(request.url, 'http://lan-file-drop.local');
  } catch {
    sendError(response, 400, 'Invalid request URL.');
    return;
  }

  if (requestUrl.pathname === '/health') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      send(response, 405, 'Method not allowed.', { Allow: 'GET, HEAD' });
      return;
    }
    send(response, 200, request.method === 'HEAD' ? '' : 'ok', {
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    return;
  }

  const relativePath = requestUrl.pathname.slice(state.basePath.length);
  if (Object.hasOwn(PUBLIC_FILES, relativePath)) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      send(response, 405, 'Method not allowed.', { Allow: 'GET, HEAD' });
      return;
    }
    await servePublicFile(response, PUBLIC_FILES[relativePath]);
    return;
  }

  if (relativePath === 'api/files') {
    if (request.method === 'GET' || request.method === 'HEAD') {
      const files = await listFiles(state);
      if (request.method === 'HEAD') {
        send(response, 200, '', { 'Cache-Control': 'no-store' });
      } else {
        sendJson(response, 200, { files });
      }
      return;
    }

    if (request.method === 'POST') {
      await handleUpload(request, response, requestUrl, state);
      return;
    }

    request.resume();
    send(response, 405, 'Method not allowed.', { Allow: 'GET, HEAD, POST' });
    return;
  }

  const downloadMatch = /^files\/([^/]+)$/.exec(relativePath);
  if (downloadMatch) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      request.resume();
      send(response, 405, 'Method not allowed.', { Allow: 'GET, HEAD' });
      return;
    }
    await handleDownload(request, response, downloadMatch[1], state);
    return;
  }

  sendError(response, 404, 'Not found.');
}

async function createLanFileServer(options = {}) {
  const uploadDir = path.resolve(options.uploadDir || path.join(__dirname, 'uploads'));
  const maxFileSize = options.maxFileSize || DEFAULT_MAX_FILE_SIZE;
  if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) {
    throw new Error('The maximum file size must be a positive integer.');
  }

  const state = {
    basePath: '/',
    uploadDir,
    dataDir: path.join(uploadDir, 'data'),
    metadataDir: path.join(uploadDir, 'metadata'),
    temporaryDir: path.join(uploadDir, 'temporary'),
    maxFileSize,
    maxFileSizeMb: Math.floor(maxFileSize / (1024 * 1024)),
  };

  await Promise.all([
    fsp.mkdir(state.dataDir, { recursive: true }),
    fsp.mkdir(state.metadataDir, { recursive: true }),
    fsp.mkdir(state.temporaryDir, { recursive: true }),
  ]);

  const server = http.createServer((request, response) => {
    routeRequest(request, response, state).catch((error) => {
      console.error('Request failed:', error);
      if (!response.headersSent && !response.destroyed) {
        sendError(response, 500, 'Unexpected server error.');
      } else if (!response.destroyed) {
        response.destroy();
      }
    });
  });

  return {
    basePath: state.basePath,
    maxFileSize,
    server,
    uploadDir,
    listen({ host = DEFAULT_HOST, port = DEFAULT_PORT } = {}) {
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve(server.address());
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    close() {
      if (!server.listening) {
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections?.();
      });
    },
  };
}

function privateIpv4Addresses() {
  const addresses = [];
  for (const [interfaceName, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) {
        continue;
      }
      const isPrivate = /^10\./.test(entry.address)
        || /^192\.168\./.test(entry.address)
        || /^172\.(1[6-9]|2\d|3[01])\./.test(entry.address);
      addresses.push({ address: entry.address, interfaceName, isPrivate });
    }
  }

  return addresses.sort((left, right) => Number(right.isPrivate) - Number(left.isPrivate));
}

function formatMegabytes(bytes) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(bytes / (1024 * 1024));
}

async function startFromCommandLine() {
  let configuration;
  try {
    configuration = getConfiguration();
  } catch (error) {
    console.error(`Configuration error: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const app = await createLanFileServer(configuration);
  let address;
  try {
    address = await app.listen({ host: configuration.host, port: configuration.port });
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      console.error(`Port ${configuration.port} is already in use. Try: PORT=8081 npm start`);
    } else {
      console.error(`Could not start the server: ${error.message}`);
    }
    process.exitCode = 1;
    return;
  }

  const actualPort = typeof address === 'object' ? address.port : configuration.port;
  const urls = configuration.host === '0.0.0.0'
    ? privateIpv4Addresses().map(({ address: ip }) => `http://${ip}:${actualPort}${app.basePath}`)
    : [`http://${configuration.host}:${actualPort}${app.basePath}`];

  console.log('\nLAN File Drop is ready.');
  console.log('\nOpen the SAME URL on the Fire tablet and the iPad:');
  if (urls.length === 0) {
    console.log(`  http://<this-computer-ip>:${actualPort}${app.basePath}`);
  } else {
    for (const url of urls) {
      console.log(`  ${url}`);
    }
  }
  console.log(`\nFiles are stored in: ${app.uploadDir}`);
  console.log(`Per-file limit: ${formatMegabytes(app.maxFileSize)} MB`);
  console.log('Keep this window open. Press Ctrl+C to stop.\n');

  const shutDown = async () => {
    console.log('\nStopping LAN File Drop...');
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', shutDown);
  process.once('SIGTERM', shutDown);
}

module.exports = {
  createLanFileServer,
  getConfiguration,
  parseRange,
  sanitizeFileName,
};

if (require.main === module) {
  startFromCommandLine().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
