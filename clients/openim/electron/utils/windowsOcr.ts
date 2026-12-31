import { spawn } from "node:child_process";
import path from "node:path";

const pdfPagesPerBatch = 6;
const learningPdfOcrPageLimit = 24;

// Fixed code, byte-only stdin; no paths, commands, URLs, or account environment.
export const windowsOcrScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation'+[char]96+'1' } | Select-Object -First 1
function Await($operation, $resultType) {
  $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
  $task.GetAwaiter().GetResult()
}
function Write-Bytes($stream, $encoded) {
  $writer = [Windows.Storage.Streams.DataWriter]::new($stream)
  try {
    $writer.WriteBytes([Convert]::FromBase64String($encoded))
    $null = Await $writer.StoreAsync() ([uint32])
    $writer.DetachStream() | Out-Null
    $stream.Seek(0)
  } finally { $writer.Dispose() }
}
function Read-Lines($stream, $engine) {
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $maximum = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
  if ($decoder.PixelWidth -gt $maximum -or $decoder.PixelHeight -gt $maximum) { throw 'OCR_IMAGE_DIMENSION' }
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap])
  try {
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $result.Lines | ForEach-Object {
      $words = @($_.Words)
      $minY = ($words | ForEach-Object { $_.BoundingRect.Y } | Measure-Object -Minimum).Minimum
      $maxY = ($words | ForEach-Object { $_.BoundingRect.Y + $_.BoundingRect.Height } | Measure-Object -Maximum).Maximum
      $minX = ($words | ForEach-Object { $_.BoundingRect.X } | Measure-Object -Minimum).Minimum
      @{ text=$_.Text; x=$minX; y=$minY; height=($maxY-$minY) }
    }
  } finally { $bitmap.Dispose() }
}
try {
  $inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('zh-Hans'))
  if (!$engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (!$engine) { throw 'OCR_LANGUAGE_UNAVAILABLE' }
  $results = @()
  if ($inputData.pdf) {
    $null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]
    $null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType=WindowsRuntime]
    $asAction = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and !$_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
    $pdfStream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    try {
      Write-Bytes $pdfStream $inputData.pdf
      $pdf = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($pdfStream)) ([Windows.Data.Pdf.PdfDocument])
      $pages = @($inputData.pages)
      if (!$inputData.pages -or $pages.Count -gt ${pdfPagesPerBatch}) { throw 'OCR_INVALID_PAGE' }
      foreach ($number in $pages) {
        if ($number -lt 1 -or $number -gt $pdf.PageCount) { throw 'OCR_INVALID_PAGE' }
        $page = $pdf.GetPage([uint32]($number - 1))
        $stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
        try {
          $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
          $limit = [Math]::Min(2500, [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension)
          $scale = $limit / [Math]::Max($page.Size.Width, $page.Size.Height)
          $options.DestinationWidth = [uint32][Math]::Max(1, [Math]::Floor($page.Size.Width * $scale))
          $options.DestinationHeight = [uint32][Math]::Max(1, [Math]::Floor($page.Size.Height * $scale))
          $action = $page.RenderToStreamAsync($stream, $options)
          $task = $asAction.Invoke($null, @($action))
          $null = $task.GetAwaiter().GetResult()
          $stream.Seek(0)
          $results += ,@{ lines=@(Read-Lines $stream $engine) }
        } finally { $stream.Dispose(); $page.Dispose() }
      }
    } finally { $pdfStream.Dispose() }
  }
  foreach ($tile in $inputData.tiles) {
    $stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    try {
      Write-Bytes $stream $tile
      $results += ,@{ lines=@(Read-Lines $stream $engine) }
    } finally { $stream.Dispose() }
  }
  @{ ok=$true; language=$engine.RecognizerLanguage.LanguageTag; results=$results } | ConvertTo-Json -Depth 8 -Compress
} catch {
  @{ ok=$false; code=($(if ($_.Exception.Message -like '*OCR_LANGUAGE_UNAVAILABLE*') { 'OCR_LANGUAGE_UNAVAILABLE' } elseif ($_.Exception.Message -like '*OCR_IMAGE_DIMENSION*') { 'OCR_IMAGE_DIMENSION' } else { 'OCR_FAILED' })) } | ConvertTo-Json -Compress
  exit 1
}
`;
export function runWindowsOcr(
  tiles: string[],
  signal: AbortSignal,
): Promise<WindowsOcrResult> {
  return recognize({ tiles }, signal);
}

type WindowsOcrResult = {
  language: string;
  results: { lines: { text: string; y: number; height: number }[] }[];
};

export async function runLearningOcr(bytes: Buffer, format: "image" | "pdf", signal: AbortSignal, pages: number[] = []) {
  const encoded = bytes.toString("base64");
  const read = (lines: WindowsOcrResult["results"][number]["lines"]) =>
    lines.map(({ text }) => text).join("\n").trim();
  if (format === "image") {
    const { results } = await recognize({ tiles: [encoded] }, signal);
    return { text: read(results[0].lines) };
  }
  const selected = pages.slice(0, learningPdfOcrPageLimit);
  const extracted: { page: number; text: string }[] = [];
  for (let index = 0; index < selected.length; index += pdfPagesPerBatch) {
    signal.throwIfAborted();
    const batch = selected.slice(index, index + pdfPagesPerBatch);
    try {
      const { results } = await recognize({ pdf: encoded, pages: batch }, signal);
      for (const [index, { lines }] of results.entries()) {
        const page = batch[index], body = read(lines);
        if (body) extracted.push({ page, text: `### 第 ${page} 页 OCR\n\n${body}` });
      }
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`扫描 PDF 第 ${batch.join("、")} 页未能识别。${error instanceof Error ? error.message : ""}`);
    }
  }
  return {
    text: extracted.map(page => page.text).join("\n\n"),
    pages: extracted,
    ...(selected.length < pages.length ? { truncated: true } : {}),
  };
}

function recognize(input: { tiles: string[] } | { pdf: string; pages: number[] }, signal: AbortSignal): Promise<WindowsOcrResult> {
  if (process.platform !== "win32")
    throw new Error("图片识字目前支持 Windows 10/11 桌面端。");
  if (signal.aborted) return Promise.reject(new Error("已取消识别。"));
  const env = Object.fromEntries(
    ["SystemRoot", "WINDIR", "TEMP", "TMP"].flatMap((key) =>
      process.env[key] ? [[key, process.env[key]!]] : [],
    ),
  );
  const executable = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      executable,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(windowsOcrScript, "utf16le").toString("base64"),
      ],
      { windowsHide: true, shell: false, env, stdio: ["pipe", "pipe", "ignore"] },
    );
    let output = "",
      done = false;
    const finish = (error?: Error, result?: any) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      child.kill();
      if (error) reject(error);
      else resolve(result);
    };
    const cancel = () => finish(new Error("已取消识别。"));
    const timer = setTimeout(
      () => finish(new Error("pdf" in input ? "该批页面识别超时。" : "识别超时，请缩小图片后重试。")),
      45000,
    );
    signal.addEventListener("abort", cancel, { once: true });
    child.on("error", () => finish(new Error("Windows 识字服务无法启动。")));
    child.stdin.on("error", () => finish(new Error("Windows 识字服务已停止。")));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (Buffer.byteLength(output) > 512000)
        finish(new Error("识别文字过多，请分批处理。"));
    });
    child.on("close", () => {
      try {
        const value = JSON.parse(output.replace(/^\uFEFF/, "").trim());
        if (!value.ok)
          throw new Error(
            value.code === "OCR_LANGUAGE_UNAVAILABLE"
              ? "系统没有可用的识字语言，请在 Windows 设置中安装中文或英文语言包。"
              : value.code === "OCR_IMAGE_DIMENSION"
              ? "图片尺寸超过 Windows 识字上限。"
              : "pdf" in input ? "扫描 PDF 的本机识别失败。" : "图片识别失败，请换一张清晰的 PNG/JPG 图片重试。",
          );
        if (
          typeof value.language !== "string" ||
          !Array.isArray(value.results) ||
          value.results.length !== ("tiles" in input ? input.tiles.length : input.pages.length) ||
          value.results.some((item: WindowsOcrResult["results"][number]) =>
            !Array.isArray(item?.lines) || item.lines.some((line) => typeof line?.text !== "string"))
        )
          throw new Error("识别结果格式异常。");
        finish(undefined, value);
      } catch (error) {
        finish(error instanceof Error ? error : new Error("图片识别失败。"));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}
