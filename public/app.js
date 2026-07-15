'use strict';

const fileInput = document.querySelector('#file-input');
const uploadButton = document.querySelector('#upload-button');
const selectionSummary = document.querySelector('#selection-summary');
const uploadProgress = document.querySelector('#upload-progress');
const progressLabel = document.querySelector('#progress-label');
const progressPercent = document.querySelector('#progress-percent');
const progressBar = document.querySelector('#progress-bar');
const uploadMessage = document.querySelector('#upload-message');
const refreshButton = document.querySelector('#refresh-button');
const filesStatus = document.querySelector('#files-status');
const fileList = document.querySelector('#file-list');

const basePath = window.location.pathname.endsWith('/')
  ? window.location.pathname
  : `${window.location.pathname}/`;

function resourceUrl(relativePath) {
  return new URL(relativePath, `${window.location.origin}${basePath}`);
}

function formatBytes(bytes) {
  if (bytes === 0) {
    return '0 bytes';
  }

  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** unitIndex);
  const digits = unitIndex === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

function formatDate(isoDate) {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function setUploadMessage(message, type = '') {
  uploadMessage.textContent = message;
  uploadMessage.className = `message${type ? ` ${type}` : ''}`;
}

function updateSelection() {
  const files = Array.from(fileInput.files || []);
  uploadButton.disabled = files.length === 0;

  if (files.length === 0) {
    selectionSummary.textContent = 'No file selected';
  } else if (files.length === 1) {
    selectionSummary.textContent = `${files[0].name} · ${formatBytes(files[0].size)}`;
  } else {
    selectionSummary.textContent = `${files.length} files selected`;
  }
  setUploadMessage('');
}

function uploadOneFile(file, position, total) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const url = resourceUrl('api/files');
    url.searchParams.set('name', file.name);

    request.open('POST', url);
    request.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

    request.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable) {
        progressLabel.textContent = `Uploading ${position} of ${total}: ${file.name}`;
        progressPercent.textContent = '…';
        progressBar.removeAttribute('value');
        return;
      }

      const percent = Math.round((event.loaded / event.total) * 100);
      progressLabel.textContent = `Uploading ${position} of ${total}: ${file.name}`;
      progressPercent.textContent = `${percent}%`;
      progressBar.value = percent;
      progressBar.textContent = `${percent}%`;
    });

    request.addEventListener('load', () => {
      let payload = {};
      try {
        payload = JSON.parse(request.responseText || '{}');
      } catch {
        // A friendly fallback below is more useful than the parsing error.
      }

      if (request.status >= 200 && request.status < 300) {
        resolve(payload);
      } else {
        reject(new Error(payload.error || `Upload failed (${request.status}).`));
      }
    });
    request.addEventListener('error', () => reject(new Error('The server connection was lost.')));
    request.addEventListener('abort', () => reject(new Error('The upload was cancelled.')));
    request.send(file);
  });
}

async function uploadSelectedFiles() {
  const files = Array.from(fileInput.files || []);
  if (files.length === 0) {
    return;
  }

  uploadButton.disabled = true;
  fileInput.disabled = true;
  uploadProgress.hidden = false;
  progressBar.value = 0;
  progressPercent.textContent = '0%';
  setUploadMessage('');

  try {
    for (let index = 0; index < files.length; index += 1) {
      await uploadOneFile(files[index], index + 1, files.length);
    }
    const label = files.length === 1 ? 'File uploaded.' : `${files.length} files uploaded.`;
    setUploadMessage(`${label} It is ready to download.`, 'success');
    fileInput.value = '';
    updateSelection();
    await loadFiles();
  } catch (error) {
    setUploadMessage(error.message || 'Upload failed.', 'error');
  } finally {
    fileInput.disabled = false;
    uploadButton.disabled = (fileInput.files || []).length === 0;
    uploadProgress.hidden = true;
  }
}

function makeFileListItem(file) {
  const item = document.createElement('li');
  item.className = 'file-item';

  const details = document.createElement('div');
  details.className = 'file-details';

  const name = document.createElement('strong');
  name.className = 'file-name';
  name.textContent = file.name;

  const metadata = document.createElement('span');
  metadata.className = 'file-metadata';
  const date = formatDate(file.uploadedAt);
  metadata.textContent = `${formatBytes(file.size)}${date ? ` · ${date}` : ''}`;

  const link = document.createElement('a');
  link.className = 'download-button';
  link.href = resourceUrl(`files/${encodeURIComponent(file.id)}`);
  link.download = file.name;
  link.textContent = 'Download';

  details.append(name, metadata);
  item.append(details, link);
  return item;
}

async function loadFiles() {
  refreshButton.disabled = true;
  filesStatus.hidden = false;
  filesStatus.className = 'loading-state';
  filesStatus.textContent = 'Loading files…';
  fileList.replaceChildren();

  try {
    const response = await fetch(resourceUrl('api/files'), {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    const payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.error || `Could not load files (${response.status}).`);
    }

    if (!payload.files.length) {
      filesStatus.textContent = 'No files yet. Upload one above.';
      filesStatus.className = 'empty-state';
      return;
    }

    filesStatus.hidden = true;
    fileList.append(...payload.files.map(makeFileListItem));
  } catch (error) {
    filesStatus.textContent = error.message || 'Could not load the file list.';
    filesStatus.className = 'loading-state error';
  } finally {
    refreshButton.disabled = false;
  }
}

fileInput.addEventListener('change', updateSelection);
uploadButton.addEventListener('click', uploadSelectedFiles);
refreshButton.addEventListener('click', loadFiles);

updateSelection();
loadFiles();
