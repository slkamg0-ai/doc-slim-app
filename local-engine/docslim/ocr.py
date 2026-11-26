"""Windows built-in WinRT OCR bridge (zero external model downloads)."""

from __future__ import annotations

import functools
import os
import shutil
import subprocess
import sys
import tempfile

_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_PROBE_PS_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime] | Out-Null
$langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
if ($null -eq $langs -or $langs.Count -eq 0) {
    exit 1
}
Write-Output 'OK'
"""

_OCR_PS_SCRIPT = r"""
param(
    [Parameter(Mandatory = $true)][string]$ImagePath,
    [string]$PreferredLang = 'ko'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRt {
    param($WinRtTask, $ResultType)
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

$engine = $null
foreach ($candidate in @($PreferredLang, 'ko', 'en-US')) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
    try {
        $langObj = [Windows.Globalization.Language]::new($candidate)
        if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($langObj)) {
            $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj)
            if ($null -ne $engine) { break }
        }
    } catch {
        # Try next fallback language.
    }
}

if ($null -eq $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if ($null -eq $engine) {
    exit 0
}

$fileStream = [System.IO.File]::OpenRead($ImagePath)
try {
    $randomStream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fileStream)
    try {
        $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($randomStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        try {
            $ocrResult = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
            if ($null -ne $ocrResult) {
                $lines = @()
                foreach ($line in $ocrResult.Lines) {
                    if ($null -ne $line -and -not [string]::IsNullOrWhiteSpace($line.Text)) {
                        $lines += $line.Text
                    }
                }
                if ($lines.Count -gt 0) {
                    [Console]::Out.Write(($lines -join "`n"))
                } elseif (-not [string]::IsNullOrWhiteSpace($ocrResult.Text)) {
                    [Console]::Out.Write($ocrResult.Text)
                }
            }
        } finally {
            $bitmap.Dispose()
        }
    } finally {
        $randomStream.Dispose()
    }
} finally {
    $fileStream.Dispose()
}
"""


def _find_windows_powershell() -> str | None:
    if sys.platform != "win32":
        return None
    return shutil.which("powershell.exe") or shutil.which("powershell")


@functools.lru_cache(maxsize=1)
def is_winrt_ocr_available() -> bool:
    """Return True if Windows built-in WinRT OCR is available on this host."""
    ps_exe = _find_windows_powershell()
    if not ps_exe:
        return False
    try:
        proc = subprocess.run(
            [ps_exe, "-NoProfile", "-NonInteractive", "-Command", _PROBE_PS_SCRIPT],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            creationflags=_CREATE_NO_WINDOW,
        )
        return proc.returncode == 0 and "OK" in proc.stdout
    except Exception:
        return False


def ocr_image_bytes(image_bytes: bytes, lang: str = "ko") -> str:
    """Run Windows WinRT OCR on image bytes, preferring `lang` (default 'ko') then 'en-US'.

    Returns an empty string gracefully if WinRT OCR is unavailable or fails.
    """
    if not image_bytes or not is_winrt_ocr_available():
        return ""

    ps_exe = _find_windows_powershell()
    if not ps_exe:
        return ""

    img_path: str | None = None
    ps_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as img_tmp:
            img_tmp.write(image_bytes)
            img_path = img_tmp.name

        with tempfile.NamedTemporaryFile(
            suffix=".ps1", mode="w", encoding="utf-8", delete=False
        ) as ps_tmp:
            ps_tmp.write(_OCR_PS_SCRIPT)
            ps_path = ps_tmp.name

        proc = subprocess.run(
            [
                ps_exe,
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                ps_path,
                "-ImagePath",
                img_path,
                "-PreferredLang",
                lang or "ko",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            creationflags=_CREATE_NO_WINDOW,
        )
        if proc.returncode != 0:
            return ""
        return proc.stdout.strip()
    except Exception:
        return ""
    finally:
        for tmp_path in (img_path, ps_path):
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
