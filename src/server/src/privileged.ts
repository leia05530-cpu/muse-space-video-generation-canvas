// Host-side handlers.
// 1) writeRefFrame: materialize a canvas reference frame (base64 from the
//    client) as a real local image file so the background video-generation
//    agent can pass it to media.generate_video as an image reference entry.
//    The incoming bytes are NEVER trusted: whatever the client produced
//    (canvas JPEG, raw WebP/PNG from a blob, or a broken/1x1 canvas export)
//    is decoded and re-encoded with ffmpeg into a verified baseline JPEG
//    (max 1280px wide) and probed for sane dimensions before the path is
//    returned. Undecodable or degenerate inputs throw, and the calling
//    action turns that into an error naming the exact reference image —
//    this is what fixed "The source image cannot be decoded" failures
//    where a non-JPEG payload was saved under a .jpg name.
// 1b) normalizeImage: same decode-verify-re-encode for reference images
//    consumed as base64 by the vision model (generateImage refImages,
//    batchGenerate upstreamImages, reverseImagePrompt).
// 1c) readBlobImageJpeg: read a stored asset's ORIGINAL bytes straight from
//    this Space's blob store (object filename = sha256(blobKey)) and run the
//    same decode-verify-re-encode. Reference images for video/image
//    generation prefer this path so the client's canvas export (which an
//    outdated cached page can corrupt, e.g. 1x1 exports) is only a fallback.
// 2) mergeVideos: really concatenate several video clips into one mp4 file
//    with ffmpeg (normalize size/fps/audio, then concat filter + re-encode).
// 3) searchWebImages: public web image search for the Agent's 找素材 flow —
//    runs the bundled image-search CLI, downloads the chosen candidates
//    (browser-like preflight headers), validates image magic, re-encodes to
//    a bounded JPEG with ffmpeg, and returns the bytes so the action can
//    store them in this Space's blobs (never a hotlinked external URL).
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const privilegedContracts = definePrivilegedContracts({
  writeRefFrame: {
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      filename: z.string().regex(/^[A-Za-z0-9._-]+$/).max(140),
      dataBase64: z.string().min(1).max(12_000_000),
    }),
    response: z.object({ path: z.string(), width: z.number(), height: z.number() }),
    capabilities: ["fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  normalizeImage: {
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      dataBase64: z.string().min(1).max(12_000_000),
    }),
    response: z.object({ dataBase64: z.string(), width: z.number(), height: z.number() }),
    capabilities: ["fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  readBlobImageJpeg: {
    // 服务端按 blobKey 直接读本 Space 资产存储里的原图字节并转码校验，
    // 参考图不再依赖客户端 canvas 导出（旧版/缓存页面导出的字节不可控，
    // 是「源图无法解码」反复出现的结构性来源）。blob 对象文件名为
    // sha256(blobKey)，位于 <spaceDir>/blobs/objects/<前2位>/<哈希>。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({ dataBase64: z.string(), width: z.number(), height: z.number() }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  extractBlobVideoFrame: {
    // Agent @视频 引用需要关键帧作参考图：按 blobKey 直读本 Space 资产存储
    // 里的视频原文件，ffmpeg 抽一帧并转码为已校验的基线 JPEG 返回。
    // 与 readBlobImageJpeg 同一条「服务端原图」通道，不经客户端导出。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({ dataBase64: z.string(), width: z.number(), height: z.number() }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  extractBlobVideoPoster: {
    // 视频节点缩略图（海报帧）：按 blobKey 直读本 Space 资产存储里的视频原
    // 文件，ffmpeg 抽中段一帧并转码为已校验的基线 JPEG（长边 ≤640）返回，
    // 由 action 存为海报 blob。节点常态只渲染这张静态图，不再依赖浏览器
    // 对 <video preload="metadata"> 的首帧绘制（该行为在 WebView/多视频
    // 并发时经常只剩黑底，是「视频不见了」的直接原因）。纯本地抽帧，
    // 不消耗任何生成额度。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({ dataBase64: z.string(), width: z.number(), height: z.number() }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  mergeVideos: {
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      clips: z
        .array(z.object({ dataBase64: z.string().min(1).max(45_000_000) }))
        .min(2)
        .max(12),
    }),
    response: z.object({
      dataBase64: z.string(),
      durationSec: z.number(),
      clipDurations: z.array(z.number()),
    }),
    capabilities: ["fs.write", "process.exec"],
    timeoutMs: 280000,
  },
  mergeBlobVideos: {
    // 服务端按 blobKey 直读本 Space 资产存储里的视频原文件并拼接：
    // 长视频任务链在 completeVideoNode 回调里自动合成时没有客户端参与，
    // 不能要求客户端再把每段字节传一遍。blob 对象文件名为 sha256(blobKey)，
    // 位于 <spaceDir>/blobs/objects/<前2位>/<哈希>，与 readBlobImageJpeg 同源。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKeys: z.array(z.string().min(1).max(300)).min(2).max(12),
    }),
    response: z.object({
      dataBase64: z.string(),
      durationSec: z.number(),
      clipDurations: z.array(z.number()),
    }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 280000,
  },
  mergeBlobVideosBegin: {
    // 长视频自动合成的分块通道（begin/chunk/end 三件套）。背景：成片
    // 整段 base64 回传会被 daemon 响应截断（6 段约 42MB 成片实测
    // "response was truncated"）；把成片文件直写 blob 对象目录也不行
    // ——ctx.blobs 有注册表，直写的文件 getUrl 报 key not found。
    // 唯一可靠路径是字节回到 action 后 ctx.blobs.put 注册：begin 在
    // 服务端直读各段并合并、把成片留在 merge-tmp/<mergeId>/，只回
    // 元数据；action 再用 mergeBlobChunk 分块取回字节组装后 put。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKeys: z.array(z.string().min(1).max(300)).min(2).max(12),
    }),
    response: z.object({
      mergeId: z.string(),
      bytes: z.number(),
      durationSec: z.number(),
      clipDurations: z.array(z.number()),
    }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 280000,
  },
  mergeBlobChunk: {
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      mergeId: z.string().regex(/^[A-Za-z0-9-]+$/).max(80),
      offset: z.number().int().min(0),
      length: z.number().int().min(1).max(8_000_000),
    }),
    response: z.object({ dataBase64: z.string() }),
    capabilities: ["fs.read"],
    timeoutMs: 60000,
  },
  mergeBlobEnd: {
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      mergeId: z.string().regex(/^[A-Za-z0-9-]+$/).max(80),
    }),
    response: z.object({ ok: z.boolean() }),
    capabilities: ["fs.write"],
    timeoutMs: 30000,
  },
  readBlobChunk: {
    // 媒体播放/下载的备用通道：按 blobKey 直读本 Space 资产存储里的原
    // 文件，按 [offset, offset+length) 分块回字节。blob 直连地址
    // （./blobs/<…>）在用户生产 WebView 里对 <video> 播放不可靠（直连
    // 报错、fetch 兜底也卡住，实报两轮），而 action 通道是页面与服务端
    // 之间唯一实证可靠的传输：客户端经 getMediaChunk 逐块取回字节、
    // 本地拼成 Blob object URL 播放/下载，不再依赖网关对视频的
    // Range/Content-Type/跨源处理。与 mergeBlobChunk 同一读法。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
      offset: z.number().int().min(0),
      length: z.number().int().min(1).max(8_000_000),
    }),
    response: z.object({ dataBase64: z.string(), totalBytes: z.number() }),
    capabilities: ["fs.read"],
    timeoutMs: 60000,
  },
  searchWebImages: {
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      query: z.string().trim().min(1).max(200),
      count: z.number().int().min(1).max(8),
    }),
    response: z.object({
      items: z.array(
        z.object({
          title: z.string(),
          description: z.string(),
          sourceUrl: z.string(),
          imageUrl: z.string(),
          dataBase64: z.string(),
          contentType: z.string(),
        }),
      ),
      error: z.string().optional(),
    }),
    capabilities: ["fs.write", "process.exec"],
    timeoutMs: 240000,
  },
});

type ProbeInfo = { width: number; height: number; duration: number; hasAudio: boolean; vcodec: string; acodec: string };

async function probe(path: string): Promise<ProbeInfo> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v", "error",
      "-show_entries", "stream=codec_type,codec_name,width,height",
      "-show_entries", "format=duration",
      "-of", "json",
      path,
    ],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as {
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number }[];
    format?: { duration?: string };
  };
  const video = parsed.streams?.find((s) => s.codec_type === "video");
  if (!video?.width || !video?.height) throw new Error("片段里没有可用的视频轨");
  const audio = parsed.streams?.find((s) => s.codec_type === "audio");
  return {
    width: video.width,
    height: video.height,
    duration: Number(parsed.format?.duration ?? 0) || 0,
    hasAudio: Boolean(audio),
    vcodec: video.codec_name ?? "",
    acodec: audio?.codec_name ?? "",
  };
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

// 按 blobKey 定位资产对象文件：主位置 <spaceDir>/blobs/objects/<前2位>/<sha256>。
// 找不到时回退扫描 <spaceDir>/.space-build/data-workspaces/*/blobs/objects——
// 构建/沙箱环境里 blob 写入根与 spaceDir 可能不一致（实测：沙箱新生成的
// 图片/视频只落在 data-workspaces 数据区，按主位置直读会误报「找不到原图」
// 并卡住长视频任务链与自动合成）。生产环境两者同目录，回退分支不会命中。
async function findBlobObjectPath(spaceDir: string, blobKey: string): Promise<string | null> {
  const hash = createHash("sha256").update(blobKey).digest("hex");
  const rel = join("blobs", "objects", hash.slice(0, 2), hash);
  const primary = join(spaceDir, rel);
  try {
    await stat(primary);
    return primary;
  } catch { /* 继续回退扫描 */ }
  try {
    const wsRoot = join(spaceDir, ".space-build", "data-workspaces");
    const entries = await readdir(wsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(wsRoot, entry.name, rel);
      try {
        await stat(candidate);
        return candidate;
      } catch { /* 下一个 */ }
    }
  } catch { /* 没有 data-workspaces 目录 */ }
  return null;
}

// Decode any image bytes (JPEG/PNG/WebP/GIF/BMP/AVIF…) and re-encode them
// as a baseline JPEG, longest side ≤ 1280, then probe the result: it must
// really be an mjpeg stream with sane dimensions (≥64px — a 1x1 canvas
// export or a truncated file is rejected here, not by the generator).
// Throws an Error with a user-readable Chinese message on any failure.
async function transcodeImageToJpeg(rawPath: string, outPath: string): Promise<{ width: number; height: number }> {
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-v", "error",
        "-i", rawPath,
        "-vf", "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease",
        "-frames:v", "1",
        "-q:v", "4",
        outPath,
      ],
      { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
    );
  } catch {
    throw new Error("图片数据无法解码（文件损坏或格式不受支持）");
  }
  let info: { width: number; height: number; codec: string };
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height", "-of", "json", outPath],
      { maxBuffer: 1024 * 1024, timeout: 15000 },
    );
    const parsed = JSON.parse(stdout) as { streams?: { codec_name?: string; width?: number; height?: number }[] };
    const s = parsed.streams?.[0];
    info = { width: s?.width ?? 0, height: s?.height ?? 0, codec: s?.codec_name ?? "" };
  } catch {
    throw new Error("图片转码结果校验失败");
  }
  if (info.codec !== "mjpeg" || info.width < 64 || info.height < 64) {
    throw new Error(`图片尺寸异常（${info.width}×${info.height}），无法用作参考图`);
  }
  return { width: info.width, height: info.height };
}

// 把若干本地视频文件归一化画幅/fps/音轨后 concat 转码成单个 mp4。
// mergeVideos（客户端传字节）与 mergeBlobVideos（服务端直读资产）共用。
async function mergeVideoFiles(
  clipPaths: string[],
  workDir: string,
  // 给定时把成片复制到该路径并返回空 dataBase64（大文件不走 base64 回传，
  // 避免 daemon 响应截断）；不给时维持原行为（读字节回传）。
  keepFilePath?: string,
): Promise<{ dataBase64: string; durationSec: number; clipDurations: number[]; bytes: number }> {
  const infos: ProbeInfo[] = [];
  for (const path of clipPaths) infos.push(await probe(path));

  // 快速通道：各段编码/画幅/音轨一致时用 concat 解复用 + 流复制拼接
  // （无重编码，秒级完成）。长视频各段出自同一生成管线、参数通常一致；
  // 全量重编码 6 段会超过 action 的墙钟预算，流复制是这类同质片段的正解。
  // 产物时长与各段之和对不上（±2 秒外）则放弃快速通道、走下面的重编码。
  const head = infos[0];
  const uniform = head && infos.every(
    (i) => i.vcodec === head.vcodec && i.width === head.width && i.height === head.height
      && i.hasAudio === head.hasAudio && (!i.hasAudio || i.acodec === head.acodec),
  );
  if (uniform) {
    try {
      const listPath = join(workDir, "concat-list.txt");
      const listBody = clipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n");
      await writeFile(listPath, listBody);
      const outPath = join(workDir, "merged-copy.mp4");
      await execFileAsync(
        "ffmpeg",
        ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", "-movflags", "+faststart", outPath],
        { maxBuffer: 16 * 1024 * 1024, timeout: 60000 },
      );
      const outInfo = await probe(outPath);
      const expect = infos.reduce((s, i) => s + i.duration, 0);
      if (Math.abs(outInfo.duration - expect) <= 2) {
        const meta = {
          durationSec: Math.round(outInfo.duration * 10) / 10,
          clipDurations: infos.map((info) => Math.round(info.duration * 10) / 10),
        };
        if (keepFilePath) {
          await copyFile(outPath, keepFilePath);
          const st = await stat(keepFilePath);
          return { dataBase64: "", bytes: st.size, ...meta };
        }
        const bytes = await readFile(outPath);
        return { dataBase64: bytes.toString("base64"), bytes: bytes.length, ...meta };
      }
    } catch { /* 流复制失败 → 回退重编码拼接 */ }
  }

  // 目标画幅取第一段（等比缩放 + 黑边补齐），上限 1920 宽，避免超大转码。
  const first = infos[0];
  if (!first) throw new Error("没有可合成的片段");
  const scaleDown = Math.min(1, 1920 / first.width, 1920 / first.height);
  const targetW = even(first.width * scaleDown);
  const targetH = even(first.height * scaleDown);

  const ffmpegArgs: string[] = ["-y", "-v", "error"];
  for (const path of clipPaths) ffmpegArgs.push("-i", path);
  // 无音轨的片段补一条等长静音轨，保证 concat 的音视频段数对齐。
  const silentInputIndex = new Map<number, number>();
  infos.forEach((info, i) => {
    if (!info.hasAudio) {
      silentInputIndex.set(i, clipPaths.length + silentInputIndex.size);
      ffmpegArgs.push(
        "-f", "lavfi",
        "-t", String(Math.max(0.1, info.duration)),
        "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
      );
    }
  });

  const filters: string[] = [];
  const concatInputs: string[] = [];
  infos.forEach((info, i) => {
    filters.push(
      `[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,` +
        `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`,
    );
    const audioSrc = info.hasAudio ? i : silentInputIndex.get(i);
    filters.push(
      `[${audioSrc}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`,
    );
    concatInputs.push(`[v${i}][a${i}]`);
  });
  filters.push(
    `${concatInputs.join("")}concat=n=${infos.length}:v=1:a=1[vout][aout]`,
  );

  const outPath = join(workDir, "merged.mp4");
  ffmpegArgs.push(
    "-filter_complex", filters.join(";"),
    "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
    "-c:a", "aac", "-b:a", "128k",
    "-movflags", "+faststart",
    outPath,
  );
  await execFileAsync("ffmpeg", ffmpegArgs, { maxBuffer: 16 * 1024 * 1024 });

  const outInfo = await probe(outPath);
  const meta = {
    durationSec: Math.round(outInfo.duration * 10) / 10,
    clipDurations: infos.map((info) => Math.round(info.duration * 10) / 10),
  };
  if (keepFilePath) {
    await copyFile(outPath, keepFilePath);
    const st = await stat(keepFilePath);
    return { dataBase64: "", bytes: st.size, ...meta };
  }
  const bytes = await readFile(outPath);
  return { dataBase64: bytes.toString("base64"), bytes: bytes.length, ...meta };
}

export const privilegedHandlers = definePrivilegedHandlers(privilegedContracts, {
  async writeRefFrame(args) {
    const dir = join(args.spaceDir, "ref-frames");
    await mkdir(dir, { recursive: true });
    // 先落原始字节到临时文件，再统一转码为已校验的基线 JPEG 落到目标路径：
    // 客户端传来的字节不可信（可能是 WebP/PNG 原图，也可能是异常画布导出），
    // 文件名叫 .jpg 不代表内容可被视频生成解码。
    const rawPath = join(dir, `.raw-${args.filename}`);
    const path = join(dir, args.filename);
    await writeFile(rawPath, Buffer.from(args.dataBase64, "base64"));
    try {
      const { width, height } = await transcodeImageToJpeg(rawPath, path);
      return { path, width, height };
    } finally {
      await rm(rawPath, { force: true }).catch(() => undefined);
    }
  },

  async readBlobImageJpeg(args) {
    const objectPath = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!objectPath) throw new Error("服务端资产存储里找不到这张原图");
    const workDir = join(
      args.spaceDir,
      "material-tmp",
      `blob-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await mkdir(workDir, { recursive: true });
    try {
      const rawPath = join(workDir, "raw.bin");
      const outPath = join(workDir, "out.jpg");
      try {
        const raw = await readFile(objectPath);
        await writeFile(rawPath, raw);
      } catch {
        throw new Error("服务端资产存储里找不到这张原图");
      }
      const { width, height } = await transcodeImageToJpeg(rawPath, outPath);
      const bytes = await readFile(outPath);
      return { dataBase64: bytes.toString("base64"), width, height };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async extractBlobVideoFrame(args) {
    const objectPath = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!objectPath) throw new Error("服务端资产存储里找不到这段视频");
    const workDir = join(
      args.spaceDir,
      "material-tmp",
      `vframe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await mkdir(workDir, { recursive: true });
    try {
      const rawPath = join(workDir, "raw.bin");
      try {
        const raw = await readFile(objectPath);
        await writeFile(rawPath, raw);
      } catch {
        throw new Error("服务端资产存储里找不到这段视频");
      }
      const info = await probe(rawPath);
      const at = Math.max(0.1, Math.min(1, (info.duration || 1) / 2));
      const framePath = join(workDir, "frame.png");
      try {
        await execFileAsync(
          "ffmpeg",
          ["-y", "-v", "error", "-ss", String(at), "-i", rawPath, "-frames:v", "1", framePath],
          { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
        );
      } catch {
        throw new Error("视频关键帧抽取失败");
      }
      const outPath = join(workDir, "out.jpg");
      const { width, height } = await transcodeImageToJpeg(framePath, outPath);
      const bytes = await readFile(outPath);
      return { dataBase64: bytes.toString("base64"), width, height };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async extractBlobVideoPoster(args) {
    const objectPath = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!objectPath) throw new Error("服务端资产存储里找不到这段视频");
    const workDir = join(
      args.spaceDir,
      "material-tmp",
      `poster-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await mkdir(workDir, { recursive: true });
    try {
      const rawPath = join(workDir, "raw.bin");
      try {
        const raw = await readFile(objectPath);
        await writeFile(rawPath, raw);
      } catch {
        throw new Error("服务端资产存储里找不到这段视频");
      }
      const info = await probe(rawPath);
      const at = Math.max(0.1, Math.min(1, (info.duration || 1) / 2));
      const framePath = join(workDir, "frame.png");
      try {
        await execFileAsync(
          "ffmpeg",
          ["-y", "-v", "error", "-ss", String(at), "-i", rawPath, "-frames:v", "1",
            "-vf", "scale='min(640,iw)':-2", framePath],
          { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
        );
      } catch {
        throw new Error("视频海报帧抽取失败");
      }
      const outPath = join(workDir, "out.jpg");
      const { width, height } = await transcodeImageToJpeg(framePath, outPath);
      const bytes = await readFile(outPath);
      return { dataBase64: bytes.toString("base64"), width, height };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async normalizeImage(args) {
    const workDir = join(
      args.spaceDir,
      "material-tmp",
      `norm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await mkdir(workDir, { recursive: true });
    try {
      const rawPath = join(workDir, "raw.bin");
      const outPath = join(workDir, "out.jpg");
      await writeFile(rawPath, Buffer.from(args.dataBase64, "base64"));
      const { width, height } = await transcodeImageToJpeg(rawPath, outPath);
      const bytes = await readFile(outPath);
      return { dataBase64: bytes.toString("base64"), width, height };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async mergeVideos(args) {
    const workDir = join(
      args.spaceDir,
      "merge-tmp",
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await mkdir(workDir, { recursive: true });
    try {
      const clipPaths: string[] = [];
      for (const [i, clip] of args.clips.entries()) {
        const path = join(workDir, `clip-${i}.bin`);
        await writeFile(path, Buffer.from(clip.dataBase64, "base64"));
        clipPaths.push(path);
      }
      return await mergeVideoFiles(clipPaths, workDir);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async mergeBlobVideos(args) {
    const workDir = join(
      args.spaceDir,
      "merge-tmp",
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await mkdir(workDir, { recursive: true });
    try {
      const clipPaths: string[] = [];
      for (const blobKey of args.blobKeys) {
        const path = await findBlobObjectPath(args.spaceDir, blobKey);
        if (!path) throw new Error("服务端资产存储里找不到某段视频原文件，无法合成");
        clipPaths.push(path);
      }
      return await mergeVideoFiles(clipPaths, workDir);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async mergeBlobVideosBegin(args) {
    const mergeId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const workDir = join(args.spaceDir, "merge-tmp", mergeId);
    await mkdir(workDir, { recursive: true });
    try {
      const clipPaths: string[] = [];
      for (const blobKey of args.blobKeys) {
        const path = await findBlobObjectPath(args.spaceDir, blobKey);
        if (!path) throw new Error("服务端资产存储里找不到某段视频原文件，无法合成");
        clipPaths.push(path);
      }
      const mergedPath = join(workDir, "merged.mp4");
      const merged = await mergeVideoFiles(clipPaths, workDir, mergedPath);
      return {
        mergeId,
        bytes: merged.bytes,
        durationSec: merged.durationSec,
        clipDurations: merged.clipDurations,
      };
    } catch (e) {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
  },

  async mergeBlobChunk(args) {
    const path = join(args.spaceDir, "merge-tmp", args.mergeId, "merged.mp4");
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(args.length);
      const { bytesRead } = await fh.read(buf, 0, args.length, args.offset);
      return { dataBase64: buf.subarray(0, bytesRead).toString("base64") };
    } finally {
      await fh.close();
    }
  },

  async mergeBlobEnd(args) {
    await rm(join(args.spaceDir, "merge-tmp", args.mergeId), { recursive: true, force: true }).catch(() => undefined);
    return { ok: true };
  },

  async readBlobChunk(args) {
    const path = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!path) throw new Error("服务端资产存储里找不到这个媒体文件");
    const info = await stat(path);
    const fh = await open(path, "r");
    try {
      const want = Math.max(0, Math.min(args.length, info.size - args.offset));
      const buf = Buffer.alloc(want);
      const { bytesRead } = want > 0 ? await fh.read(buf, 0, want, args.offset) : { bytesRead: 0 };
      return { dataBase64: buf.subarray(0, bytesRead).toString("base64"), totalBytes: info.size };
    } finally {
      await fh.close();
    }
  },

  async searchWebImages(args) {
    type SearchResult = {
      media_url?: string;
      thumbnail_cdn_url?: string;
      page_url?: string;
      description?: string;
    };
    let results: SearchResult[] = [];
    try {
      const { stdout } = await execFileAsync(
        "/opt/hatch/bin/image-search",
        [args.query, "--max-results", String(Math.min(16, args.count + 8)), "--language", "zh"],
        { maxBuffer: 16 * 1024 * 1024, timeout: 60000 },
      );
      const parsed = JSON.parse(stdout) as { results?: SearchResult[] };
      results = Array.isArray(parsed.results) ? parsed.results : [];
    } catch (e) {
      return { items: [], error: `网络搜图失败：${e instanceof Error ? e.message.slice(0, 200) : "未知错误"}` };
    }
    // 优先简单 HTTPS media_url（无 query/fragment），其余保持原序；按 URL 去重。
    const seen = new Set<string>();
    const candidates = results
      .map((r, i) => ({ r, i, url: r.media_url ?? r.thumbnail_cdn_url ?? "" }))
      .filter(({ url }) => {
        if (!url.startsWith("https://") || seen.has(url)) return false;
        seen.add(url);
        return true;
      })
      .sort((a, b) => {
        const simple = (u: string) => (/^https:\/\/[^?#]+$/.test(u) ? 0 : 1);
        return simple(a.url) - simple(b.url) || a.i - b.i;
      });

    const workDir = join(
      args.spaceDir,
      "material-tmp",
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await mkdir(workDir, { recursive: true });
    const items: {
      title: string;
      description: string;
      sourceUrl: string;
      imageUrl: string;
      dataBase64: string;
      contentType: string;
    }[] = [];
    const isImageMagic = (b: Buffer): boolean => {
      if (b.length < 12) return false;
      if (b[0] === 0xff && b[1] === 0xd8) return true; // JPEG
      if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true; // PNG
      if (b.subarray(0, 4).toString("ascii") === "GIF8") return true;
      if (b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return true;
      if (b.subarray(4, 8).toString("ascii") === "ftyp") return true; // AVIF/HEIC，转码后落 JPEG
      if (b[0] === 0x42 && b[1] === 0x4d) return true; // BMP
      return false;
    };
    const fetchOne = async (
      r: SearchResult,
      url: string,
      slot: number,
    ): Promise<(typeof items)[number] | null> => {
      const rawPath = join(workDir, `raw-${slot}.bin`);
      const jpgPath = join(workDir, `img-${slot}.jpg`);
      try {
        // 浏览器式预检（跨站 Referer）：部分图片站拒绝 HEAD 但 GET 正常，
        // 预检失败不直接淘汰，以同样带 Referer 的真实下载结果为准。
        await execFileAsync(
          "curl",
          [
            "-fsSLI", "-A", "Mozilla/5.0",
            "-H", "Accept: image/png,image/jpeg,image/gif,image/webp,image/*;q=0.5",
            "-H", "Referer: https://example.com/",
            "--connect-timeout", "5", "--max-time", "8",
            url,
          ],
          { maxBuffer: 1024 * 1024, timeout: 12000 },
        ).catch(() => undefined);
        await execFileAsync(
          "curl",
          [
            "-fsSL", "-A", "Mozilla/5.0",
            "-H", "Accept: image/png,image/jpeg,image/gif,image/webp,image/*;q=0.5",
            "-H", "Referer: https://example.com/",
            "--connect-timeout", "5", "--max-time", "20",
            "--max-filesize", String(16 * 1024 * 1024),
            "-o", rawPath, url,
          ],
          { maxBuffer: 1024 * 1024, timeout: 25000 },
        );
        const info = await stat(rawPath);
        if (info.size < 2048 || info.size > 16 * 1024 * 1024) return null;
        const head = (await readFile(rawPath)).subarray(0, 16);
        if (!isImageMagic(head)) return null;
        // 统一转存为有界 JPEG（长边 ≤1600），避免超大原图与 AVIF 等格式问题。
        await execFileAsync(
          "ffmpeg",
          ["-y", "-v", "error", "-i", rawPath, "-vf", "scale='min(1600,iw)':-2", "-frames:v", "1", "-q:v", "3", jpgPath],
          { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
        );
        let bytes = await readFile(jpgPath);
        if (bytes.length > 6 * 1024 * 1024) {
          await execFileAsync(
            "ffmpeg",
            ["-y", "-v", "error", "-i", rawPath, "-vf", "scale='min(1100,iw)':-2", "-frames:v", "1", "-q:v", "5", jpgPath],
            { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
          );
          bytes = await readFile(jpgPath);
        }
        if (bytes.length < 2048 || bytes.length > 8 * 1024 * 1024) return null;
        let host = "";
        try { host = new URL(r.page_url ?? url).hostname; } catch { host = ""; }
        return {
          title: `${args.query} 素材${host ? `（${host}）` : ""}`.slice(0, 120),
          description: (r.description ?? "").slice(0, 500),
          sourceUrl: (r.page_url ?? url).slice(0, 1000),
          imageUrl: url.slice(0, 1000),
          dataBase64: bytes.toString("base64"),
          contentType: "image/jpeg",
        };
      } catch {
        return null;
      }
    };
    try {
      // 并行下载前若干候选（单请求有 30 秒墙钟预算，逐张串行会超时），
      // 按候选原序取成功的前 count 张并编号。
      const pool = candidates.slice(0, Math.min(candidates.length, args.count + 6));
      const settled = await Promise.all(pool.map(({ r, url }, slot) => fetchOne(r, url, slot)));
      for (const item of settled) {
        if (!item || items.length >= args.count) continue;
        item.title = item.title.replace("素材", `素材 ${items.length + 1}`);
        items.push(item);
      }
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (items.length === 0) {
      return { items, error: "网络搜图没有找到可下载的图片（候选均无法通过下载校验）" };
    }
    return { items };
  },
});
