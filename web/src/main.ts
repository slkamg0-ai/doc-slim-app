import {
  base64ToBytes,
  buildAiBundleMarkdown,
  buildZipArchive,
  isExportableItem,
  runBatchConversion,
  summarizeBatch,
  toOutputArchivePath,
  type BatchInputItem,
  type BatchItem,
} from './core/batch';
import {
  DEFAULT_CONVERT_OPTIONS,
  type ConvertOptions,
  type ExistingModernAction,
  type OutputMode,
  type TableFormat,
} from './core/ir';
import {
  LocalEngineClient,
  LocalEngineError,
  parseTokenFromHash,
} from './core/localClient';
import { isIgnoredPath } from './parsers/registry';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const localClient = new LocalEngineClient();
let localConnected = false;
let batchItems: BatchItem[] = [];
let selectedItemId: string | null = null;
let previewMode: 'selected' | 'bundle' = 'selected';
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;

// DOM Elements
const installBtn = document.getElementById('install-pwa-btn') as HTMLButtonElement;
const pwaModal = document.getElementById('pwa-modal') as HTMLDialogElement;
const closePwaModalBtn = document.getElementById('close-pwa-modal') as HTMLButtonElement;

const localStatusBtn = document.getElementById('local-status-btn') as HTMLButtonElement;
const localStatusText = document.getElementById('local-status-text') as HTMLSpanElement;
const localModal = document.getElementById('local-modal') as HTMLDialogElement;
const closeLocalModalBtn = document.getElementById('close-local-modal') as HTMLButtonElement;
const localTokenInput = document.getElementById('local-token-input') as HTMLInputElement;
const retryHealthBtn = document.getElementById('retry-health-btn') as HTMLButtonElement;
const localModalStatus = document.getElementById('local-modal-status') as HTMLParagraphElement;

const dropzone = document.getElementById('dropzone') as HTMLDivElement;
const fileInput = document.getElementById('file-input') as HTMLInputElement;
const folderInput = document.getElementById('folder-input') as HTMLInputElement;
const pickFilesBtn = document.getElementById('pick-files-btn') as HTMLButtonElement;
const pickFolderBtn = document.getElementById('pick-folder-btn') as HTMLButtonElement;
const pickLocalFolderBtn = document.getElementById('pick-local-folder-btn') as HTMLButtonElement;

const optOutputMode = document.getElementById('opt-output-mode') as HTMLSelectElement;
const optTableFormat = document.getElementById('opt-table-format') as HTMLSelectElement;
const optCleanPdf = document.getElementById('opt-clean-pdf') as HTMLInputElement;
const optRemoveEmpty = document.getElementById('opt-remove-empty') as HTMLInputElement;
const optIncludeMeta = document.getElementById('opt-include-meta') as HTMLInputElement;
const optHiddenSheets = document.getElementById('opt-hidden-sheets') as HTMLInputElement;
const optSpeakerNotes = document.getElementById('opt-speaker-notes') as HTMLInputElement;

const modernConfirmModal = document.getElementById('modern-confirm-modal') as HTMLDialogElement;
const closeModernModalBtn = document.getElementById('close-modern-modal') as HTMLButtonElement;
const modernConfirmDesc = document.getElementById('modern-confirm-desc') as HTMLParagraphElement;
const modernKeepBtn = document.getElementById('modern-keep-btn') as HTMLButtonElement;
const modernMdBtn = document.getElementById('modern-md-btn') as HTMLButtonElement;
const modernCancelBtn = document.getElementById('modern-cancel-btn') as HTMLButtonElement;

const statCounts = document.getElementById('stat-counts') as HTMLElement;
const statTokens = document.getElementById('stat-tokens') as HTMLElement;
const copyBundleBtn = document.getElementById('copy-bundle-btn') as HTMLButtonElement;
const downloadBundleBtn = document.getElementById('download-bundle-btn') as HTMLButtonElement;
const downloadZipBtn = document.getElementById('download-zip-btn') as HTMLButtonElement;
const saveLocalBtn = document.getElementById('save-local-btn') as HTMLButtonElement;
const clearQueueBtn = document.getElementById('clear-queue-btn') as HTMLButtonElement;

const queueBadge = document.getElementById('queue-badge') as HTMLSpanElement;
const queueList = document.getElementById('queue-list') as HTMLUListElement;
const tabSelected = document.getElementById('tab-selected') as HTMLButtonElement;
const tabBundle = document.getElementById('tab-bundle') as HTMLButtonElement;
const copyPreviewBtn = document.getElementById('copy-preview-btn') as HTMLButtonElement;
const downloadPreviewBtn = document.getElementById('download-preview-btn') as HTMLButtonElement;
const previewMeta = document.getElementById('preview-meta') as HTMLDivElement;
const previewCode = document.getElementById('preview-code') as HTMLPreElement;
const toastEl = document.getElementById('toast') as HTMLDivElement;

let toastTimer: number | undefined;
function showToast(message: string): void {
  toastEl.textContent = message;
  toastEl.classList.remove('hidden');
  if (toastTimer !== undefined) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    toastEl.classList.add('hidden');
  }, 2400);
}

function getCurrentOptions(existingModernAction: ExistingModernAction = 'keep'): ConvertOptions {
  return {
    ...DEFAULT_CONVERT_OPTIONS,
    outputMode: (optOutputMode.value as OutputMode) || 'smart',
    existingModernAction,
    tableFormat: optTableFormat.value as TableFormat,
    cleanPdfNoise: optCleanPdf.checked,
    removeEmptyRows: optRemoveEmpty.checked,
    includeMeta: optIncludeMeta.checked,
    includeHiddenSheets: optHiddenSheets.checked,
    includeSpeakerNotes: optSpeakerNotes.checked,
  };
}

function askModernFilesAction(modernCount: number | null): Promise<ExistingModernAction | null> {
  modernConfirmDesc.textContent =
    modernCount !== null
      ? `이미 현대 형식(.xlsx / .hwpx) 파일 ${modernCount}개가 포함되어 있습니다. 원칙대로 원본을 유지할까요, 아니면 저토큰 .md로 변환할까요?`
      : '로컬 폴더에 이미 현대 형식(.xlsx / .hwpx) 파일이 포함된 경우 어떻게 처리할까요? (원칙: 원본 유지)';

  return new Promise((resolve) => {
    let settled = false;
    const finish = (choice: ExistingModernAction | null): void => {
      if (settled) return;
      settled = true;
      modernKeepBtn.removeEventListener('click', onKeep);
      modernMdBtn.removeEventListener('click', onMd);
      modernCancelBtn.removeEventListener('click', onCancel);
      closeModernModalBtn.removeEventListener('click', onCancel);
      modernConfirmModal.removeEventListener('cancel', onCancel);
      if (modernConfirmModal.open) modernConfirmModal.close();
      resolve(choice);
    };
    const onKeep = (): void => finish('keep');
    const onMd = (): void => finish('to-md');
    const onCancel = (): void => finish(null);

    modernKeepBtn.addEventListener('click', onKeep);
    modernMdBtn.addEventListener('click', onMd);
    modernCancelBtn.addEventListener('click', onCancel);
    closeModernModalBtn.addEventListener('click', onCancel);
    modernConfirmModal.addEventListener('cancel', onCancel);
    modernConfirmModal.showModal();
  });
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function updateLocalEngineUi(connected: boolean): void {
  localConnected = connected;
  localStatusBtn.classList.toggle('status-online', connected);
  localStatusBtn.classList.toggle('status-offline', !connected);
  localStatusText.textContent = connected ? '로컬 엔진 연결됨' : '브라우저 전용 모드';
  pickLocalFolderBtn.classList.toggle('hidden', !connected);
  saveLocalBtn.classList.toggle('hidden', !connected);
  localModalStatus.textContent = connected
    ? '로컬 엔진(127.0.0.1:8765)이 연결되었습니다. 대용량·OCR·HWP v5가 로컬로 자동 라우팅됩니다.'
    : '로컬 엔진이 감지되지 않았습니다. 브라우저 전용 모드로 동작하며, local-engine\\start-local.bat (또는 python -m uvicorn docslim.server:app --host 127.0.0.1 --port 8765) 실행 후 재확인할 수 있습니다.';
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand below
    }
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

async function refreshLocalHealth(): Promise<void> {
  const ok = await localClient.checkHealth(1000);
  updateLocalEngineUi(ok);
}

function renderStatsAndActions(): void {
  const summary = summarizeBatch(batchItems);
  const hasItems = batchItems.length > 0;
  const hasExportable = batchItems.some(isExportableItem);

  statCounts.textContent = `${summary.total} 파일 (성공 ${summary.ok} · 경고 ${summary.warning} · 오류 ${summary.error})`;
  statTokens.textContent = `${summary.beforeTokens.toLocaleString()} → ${summary.afterTokens.toLocaleString()} (-${summary.reductionPct}%)`;
  queueBadge.textContent = `${summary.total}건`;

  copyBundleBtn.disabled = !hasExportable;
  downloadBundleBtn.disabled = !hasExportable;
  downloadZipBtn.disabled = !hasExportable;
  saveLocalBtn.disabled = !hasExportable || !localConnected;
  clearQueueBtn.disabled = !hasItems;
}

function renderQueue(): void {
  queueList.textContent = '';
  if (batchItems.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty-state';
    empty.textContent = '변환할 문서를 추가하면 여기에 결과가 표시됩니다.';
    queueList.appendChild(empty);
    return;
  }

  for (const item of batchItems) {
    const li = document.createElement('li');
    li.className = `queue-item${item.id === selectedItemId ? ' selected' : ''}${item.status === 'error' ? ' is-error' : ''}`;
    li.addEventListener('click', () => {
      selectedItemId = item.id;
      previewMode = 'selected';
      renderQueue();
      renderPreview();
    });

    const top = document.createElement('div');
    top.className = 'queue-item-top';

    const pathSpan = document.createElement('span');
    pathSpan.className = 'queue-path';
    pathSpan.textContent = item.relativePath;

    const badge = document.createElement('span');
    badge.className = `badge badge-${item.status}`;
    badge.textContent =
      item.status === 'ok'
        ? '완료'
        : item.status === 'warning'
          ? '경고'
          : item.status === 'error'
            ? '오류'
            : item.status === 'converting'
              ? '변환 중'
              : '대기';

    top.append(pathSpan, badge);
    li.appendChild(top);

    const sub = document.createElement('div');
    sub.className = 'queue-item-sub';
    const engineLabel = item.engine === 'local' ? '로컬 엔진' : '브라우저';
    const tokenText =
      item.status === 'ok' || item.status === 'warning'
        ? `${item.beforeTokens.toLocaleString()} → ${item.afterTokens.toLocaleString()} (-${item.reductionPct}%)`
        : '-';
    const leftSub = document.createElement('span');
    leftSub.textContent = engineLabel;
    const rightSub = document.createElement('span');
    rightSub.textContent = tokenText;
    sub.append(leftSub, rightSub);
    li.appendChild(sub);

    if (item.statusNote) {
      const note = document.createElement('div');
      note.className = 'queue-note';
      note.textContent = item.statusNote;
      li.appendChild(note);
    }

    queueList.appendChild(li);
  }
}

function renderPreview(): void {
  tabSelected.classList.toggle('active', previewMode === 'selected');
  tabBundle.classList.toggle('active', previewMode === 'bundle');

  if (previewMode === 'bundle') {
    const bundle = buildAiBundleMarkdown(batchItems);
    if (!bundle) {
      previewMeta.textContent = '내보낼 수 있는 변환 결과가 없습니다.';
      previewCode.textContent = '';
      copyPreviewBtn.disabled = true;
      downloadPreviewBtn.disabled = true;
      return;
    }
    const exportCount = batchItems.filter(isExportableItem).length;
    previewMeta.textContent = `AI 번들 전체 (${exportCount}개 파일 통합)`;
    previewCode.textContent = bundle;
    copyPreviewBtn.disabled = false;
    downloadPreviewBtn.disabled = false;
    return;
  }

  const selected = batchItems.find((i) => i.id === selectedItemId) ?? batchItems[0];
  if (!selected) {
    previewMeta.textContent = '파일을 선택해 변환된 Markdown을 확인하세요.';
    previewCode.textContent = '';
    copyPreviewBtn.disabled = true;
    downloadPreviewBtn.disabled = true;
    return;
  }

  selectedItemId = selected.id;
  const outExt = selected.outputExt ?? '.md';
  previewMeta.textContent = selected.outputBase64
    ? `${selected.relativePath} · 출력 형식: ${outExt} (${selected.passthrough ? '원본 유지' : '스마트 변환'})`
    : `${selected.relativePath} · ${selected.beforeTokens.toLocaleString()} → ${selected.afterTokens.toLocaleString()} 토큰 (-${selected.reductionPct}%)`;
  previewCode.textContent =
    selected.markdown || selected.statusNote || '(변환된 텍스트가 없습니다)';
  const canCopy = !selected.outputBase64 && selected.markdown.trim().length > 0;
  const canDownload = Boolean(selected.outputBase64) || selected.markdown.trim().length > 0;
  copyPreviewBtn.disabled = !canCopy;
  downloadPreviewBtn.disabled = !canDownload;
  downloadPreviewBtn.textContent = `${outExt} 저장`;
}

function renderAll(): void {
  renderStatsAndActions();
  renderQueue();
  renderPreview();
}

function countModernOfficeFiles(inputs: BatchInputItem[]): number {
  let count = 0;
  for (const item of inputs) {
    const lower = item.file.name.toLowerCase();
    if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm') || lower.endsWith('.hwpx')) {
      count += 1;
    }
  }
  return count;
}

async function processInputs(inputs: BatchInputItem[]): Promise<void> {
  if (inputs.length === 0) return;

  let modernAction: ExistingModernAction = 'keep';
  if ((optOutputMode.value as OutputMode) === 'smart') {
    const modernCount = countModernOfficeFiles(inputs);
    if (modernCount > 0) {
      const choice = await askModernFilesAction(modernCount);
      if (!choice) {
        showToast('변환을 취소했습니다.');
        return;
      }
      modernAction = choice;
    }
  }

  const opts = getCurrentOptions(modernAction);
  const { items } = await runBatchConversion(inputs, opts, {
    localClient,
    localConnected,
    onProgress: (liveItems) => {
      batchItems = [...liveItems];
      if (!selectedItemId && batchItems.length > 0) {
        selectedItemId = batchItems[0].id;
      }
      renderAll();
    },
  });

  batchItems = items;
  if (!selectedItemId && batchItems.length > 0) {
    selectedItemId = batchItems[0].id;
  }
  renderAll();
  showToast(`${items.length}개 파일 처리 완료`);
}

async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<BatchInputItem[]> {
  const results: BatchInputItem[] = [];
  const items = Array.from(dataTransfer.items ?? []);

  const readEntry = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isIgnoredPath(rel)) return;
      const fileEntry = entry as FileSystemFileEntry;
      const file = await new Promise<File>((resolve, reject) => {
        fileEntry.file(resolve, reject);
      });
      results.push({ file, relativePath: rel });
    } else if (entry.isDirectory) {
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isIgnoredPath(nextPrefix)) return;
      const dirEntry = entry as FileSystemDirectoryEntry;
      const reader = dirEntry.createReader();
      const entries: FileSystemEntry[] = [];
      while (true) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
          reader.readEntries(resolve, reject);
        });
        if (batch.length === 0) break;
        entries.push(...batch);
      }
      for (const child of entries) {
        await readEntry(child, nextPrefix);
      }
    }
  };

  if (items.some((i) => typeof i.webkitGetAsEntry === 'function')) {
    for (const item of items) {
      const entry = item.webkitGetAsEntry?.();
      if (entry) {
        await readEntry(entry, '');
      }
    }
    return results;
  }

  for (const file of Array.from(dataTransfer.files ?? [])) {
    const rel = file.webkitRelativePath || file.name;
    if (isIgnoredPath(rel)) continue;
    results.push({
      file,
      relativePath: rel,
    });
  }
  return results;
}

// Event Listeners
pickFilesBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  fileInput.click();
});

pickFolderBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  folderInput.click();
});

dropzone.addEventListener('click', () => {
  fileInput.click();
});

dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});

dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('drag-active');
});

dropzone.addEventListener('dragleave', () => {
  dropzone.classList.remove('drag-active');
});

dropzone.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropzone.classList.remove('drag-active');
  if (!e.dataTransfer) return;
  try {
    const inputs = await collectDroppedFiles(e.dataTransfer);
    await processInputs(inputs);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '파일 드롭 처리 중 오류가 발생했습니다.');
  }
});

fileInput.addEventListener('change', async () => {
  const files = Array.from(fileInput.files ?? []);
  fileInput.value = '';
  try {
    await processInputs(files.map((file) => ({ file, relativePath: file.name })));
  } catch (err) {
    showToast(err instanceof Error ? err.message : '파일 처리 중 오류가 발생했습니다.');
  }
});

folderInput.addEventListener('change', async () => {
  const files = Array.from(folderInput.files ?? []);
  folderInput.value = '';
  try {
    await processInputs(
      files.map((file) => ({
        file,
        relativePath: file.webkitRelativePath || file.name,
      })),
    );
  } catch (err) {
    showToast(err instanceof Error ? err.message : '폴더 처리 중 오류가 발생했습니다.');
  }
});

pickLocalFolderBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  try {
    const dir = await localClient.pickFolder();
    if (!dir) return;
    let modernAction: ExistingModernAction = 'keep';
    if ((optOutputMode.value as OutputMode) === 'smart') {
      const choice = await askModernFilesAction(null);
      if (!choice) {
        showToast('로컬 폴더 변환을 취소했습니다.');
        return;
      }
      modernAction = choice;
    }
    const results = await localClient.convertLocalFolder(dir, getCurrentOptions(modernAction));
    batchItems = results.map((r, idx) => ({
      id: `local-${Date.now()}-${idx}`,
      filename: r.filename,
      relativePath: r.relativePath,
      sizeBytes: 0,
      ext: '',
      status: r.status,
      statusNote: r.statusNote,
      engine: 'local',
      markdown: r.markdown,
      beforeTokens: r.beforeTokens,
      afterTokens: r.afterTokens,
      reductionPct: r.reductionPct,
      recommendLocal: r.recommendLocal,
      outputExt: r.outputExt ?? '.md',
      outputBase64: r.outputBase64,
      passthrough: r.passthrough,
    }));
    selectedItemId = batchItems[0]?.id ?? null;
    renderAll();
    showToast(`로컬 폴더 ${batchItems.length}건 변환 완료`);
  } catch (err) {
    if (err instanceof LocalEngineError && err.status === 401) {
      showToast('인증 토큰이 필요합니다. 로컬 엔진 토큰을 입력해주세요.');
      localTokenInput.value = localClient.getToken();
      localModal.showModal();
      return;
    }
    showToast(err instanceof Error ? err.message : '로컬 폴더 변환 실패');
  }
});

copyBundleBtn.addEventListener('click', async () => {
  const bundle = buildAiBundleMarkdown(batchItems);
  if (!bundle) return;
  const ok = await copyTextToClipboard(bundle);
  showToast(ok ? 'AI 번들을 클립보드에 복사했습니다.' : '클립보드 복사에 실패했습니다.');
});

downloadBundleBtn.addEventListener('click', () => {
  const bundle = buildAiBundleMarkdown(batchItems);
  if (!bundle) return;
  downloadBlob(new Blob([bundle], { type: 'text/markdown;charset=utf-8' }), '_AI_BUNDLE.md');
});

downloadZipBtn.addEventListener('click', async () => {
  try {
    downloadZipBtn.disabled = true;
    const blob = await buildZipArchive(batchItems);
    downloadBlob(blob, 'doc-slim-bundle.zip');
    showToast('ZIP 아카이브를 다운로드했습니다.');
  } finally {
    renderStatsAndActions();
  }
});

saveLocalBtn.addEventListener('click', async () => {
  const exportable = batchItems.filter(isExportableItem);
  if (exportable.length === 0) return;
  try {
    const dir = await localClient.pickFolder();
    if (!dir) return;
    const res = await localClient.saveLocal(
      dir,
      'per-file',
      exportable.map((i) => ({
        relativePath: i.relativePath,
        markdown: i.markdown,
        outputExt: i.outputExt,
        outputBase64: i.outputBase64,
      })),
    );
    showToast(`로컬 폴더에 ${res.savedPaths.length}개 파일 저장 완료`);
  } catch (err) {
    if (err instanceof LocalEngineError && err.status === 401) {
      showToast('인증 토큰이 필요합니다. 로컬 엔진 토큰을 입력해주세요.');
      localTokenInput.value = localClient.getToken();
      localModal.showModal();
      return;
    }
    showToast(err instanceof Error ? err.message : '로컬 저장 실패');
  }
});

clearQueueBtn.addEventListener('click', () => {
  batchItems = [];
  selectedItemId = null;
  renderAll();
});

tabSelected.addEventListener('click', () => {
  previewMode = 'selected';
  renderPreview();
});

tabBundle.addEventListener('click', () => {
  previewMode = 'bundle';
  renderPreview();
});

copyPreviewBtn.addEventListener('click', async () => {
  const text = previewCode.textContent ?? '';
  if (!text) return;
  const ok = await copyTextToClipboard(text);
  showToast(ok ? '미리보기 내용을 복사했습니다.' : '클립보드 복사에 실패했습니다.');
});

downloadPreviewBtn.addEventListener('click', () => {
  if (previewMode === 'bundle') {
    const text = previewCode.textContent ?? '';
    if (!text) return;
    downloadBlob(new Blob([text], { type: 'text/markdown;charset=utf-8' }), '_AI_BUNDLE.md');
    return;
  }
  const selected = batchItems.find((i) => i.id === selectedItemId);
  if (!selected) return;
  const outExt = selected.outputExt ?? '.md';
  const filename =
    toOutputArchivePath(selected.filename, outExt).split('/').pop() ?? `output${outExt}`;
  if (selected.outputBase64) {
    const bytes = base64ToBytes(selected.outputBase64);
    downloadBlob(new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' }), filename);
    return;
  }
  const text = selected.markdown;
  if (!text) return;
  downloadBlob(new Blob([text], { type: 'text/markdown;charset=utf-8' }), filename);
});

// PWA Install handling
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e as BeforeInstallPromptEvent;
});

installBtn.addEventListener('click', async () => {
  if (deferredInstallPrompt) {
    await deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice.catch(() => undefined);
    deferredInstallPrompt = null;
    return;
  }
  pwaModal.showModal();
});

closePwaModalBtn.addEventListener('click', () => pwaModal.close());
pwaModal.addEventListener('click', (e) => {
  if (e.target === pwaModal) pwaModal.close();
});

// Local Engine modal
localStatusBtn.addEventListener('click', () => {
  localTokenInput.value = localClient.getToken();
  localModal.showModal();
});

closeLocalModalBtn.addEventListener('click', () => localModal.close());
localModal.addEventListener('click', (e) => {
  if (e.target === localModal) localModal.close();
});

retryHealthBtn.addEventListener('click', async () => {
  localClient.setToken(localTokenInput.value);
  await refreshLocalHealth();
  showToast(localConnected ? '로컬 엔진 연결됨' : '로컬 엔진 미감지 (브라우저 모드 유지)');
});

// Initialization
function init(): void {
  const token = parseTokenFromHash();
  if (token) {
    localClient.setToken(token);
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => undefined);
  }

  void refreshLocalHealth();
  renderAll();
}

init();
