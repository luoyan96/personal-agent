const textExtension = /\.(txt|md|markdown|csv|tsv|json|log|ya?ml|tex)$/i;
const rasterExtension = /\.(png|jpe?g|gif|webp)$/i;

export function taskFilePreviewLimit(name: string) {
  if (textExtension.test(name)) return 512 * 1024;
  if (rasterExtension.test(name)) return 5 * 1024 * 1024;
  return 0;
}

type RasterType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export type TaskFileContents =
  | { kind: "text"; text: string }
  | { kind: "image"; mediaType: RasterType };

function startsWith(bytes: Uint8Array, signature: number[], offset = 0) {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

export function taskFileContents(name: string, bytes: Uint8Array): TaskFileContents {
  const limit = taskFilePreviewLimit(name);
  if (!limit || !bytes.length || bytes.length > limit)
    throw Error("此文件超出预览范围，请打开原件。");
  if (textExtension.test(name)) {
    if (bytes.includes(0)) throw Error("文件内容不是可预览的文本，请打开原件。");
    try {
      return { kind: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
      throw Error("此文字编码无法预览，请打开原件。");
    }
  }
  if (/\.png$/i.test(name) && startsWith(bytes, [137, 80, 78, 71, 13, 10, 26, 10]))
    return { kind: "image", mediaType: "image/png" };
  if (/\.jpe?g$/i.test(name) && startsWith(bytes, [255, 216, 255]))
    return { kind: "image", mediaType: "image/jpeg" };
  if (/\.gif$/i.test(name) && (startsWith(bytes, [71, 73, 70, 56, 55, 97]) ||
      startsWith(bytes, [71, 73, 70, 56, 57, 97])))
    return { kind: "image", mediaType: "image/gif" };
  if (/\.webp$/i.test(name) && startsWith(bytes, [82, 73, 70, 70]) &&
      startsWith(bytes, [87, 69, 66, 80], 8))
    return { kind: "image", mediaType: "image/webp" };
  throw Error("文件内容与图片格式不符，请核对原件。");
}
