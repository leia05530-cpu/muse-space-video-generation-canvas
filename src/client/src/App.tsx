import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
ArrowDown, ArrowUp, AudioLines, Box, ChevronDown, Clapperboard, Copy, Download, Eye, EyeOff,
FolderOpen, Globe, Hand, History, Image as ImageIcon, Keyboard, Layers, LayoutGrid, Loader2, LocateFixed,
Map as MapIcon, MessageSquarePlus, MoreHorizontal, MousePointer2, Music,
Pause, Play, Plus, Redo2, RotateCcw, Search, Send, SlidersHorizontal, Sparkles,
Settings2, StickyNote, Trash2, Type, Undo2, Upload, UserRound, Video, Wand2, X,
} from "lucide-react";
import { api } from "./api";
import type { Actions, CanvasData, CanvasEdge, CanvasNode, MaterialCandidate } from "../../server/src/actions";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };

const FIELDS = actionFields<typeof Actions>();

// 与服务端 BUILD_STAMP（server/src/actions.ts）保持一致的构建标识：
// getState 返回的 buildStamp 与此不一致，说明当前页面是缓存的旧版 bundle，
// 顶栏会明确提示关闭重开——避免用户拿旧页面重试、再对着旧错误猜原因。
const CLIENT_BUILD_STAMP = "2026-12-09.15";

/* ================= 媒体通道（action 分块取字节） =================
   直连定性（2026-12-09.15 复查，区分已证实与推断）：
   【已证实】直连地址就是 ctx.blobs.getUrl 给的相对地址
   ./blobs/<base64(存储键)>：无签名、无过期参数（令牌只是存储键的
   base64，永不过期），与图片节点、海报帧用的是同一条路由；生产环境
   里图片/海报经这条路由显示正常，唯独 <video> 播不了——所以不是
   404、不是过期、也不是整条路由要鉴权（要鉴权图片会一起失败）。
   文件本体经 ffprobe 验证是标准 H.264+AAC、moov 在头部，不是文件
   问题；沙箱 Chromium 用同一直连地址能正常播放（上一轮实测进度
   前进），说明地址形式本身在标准浏览器里成立。
   【推断】差异只剩媒体管线这一层：blob 响应由平台网关统一加
   CSP sandbox + nosniff 头（平台设计，画布改不了），且网关对
   <video> 的 Range 分段请求在用户 WebView 媒体栈里的处理不成立
   （<img> 不发 Range、解码路径也不同，所以图片不受影响）。生产
   网关的真实响应头在沙箱里抓不到（捕获代理只认浏览器会话），
   这一层无法在画布内修复——结论：直连不作为播放通道。
   【正式方案】播放一律走 action 分块通道（生产实证可靠：合成
   成片 42MB 经它分块搬运且逐字节一致）：按 blobKey 逐块取回字节，
   本地拼成 Blob object URL 播放/下载，不再先试直连、不再等超时。
   资源纪律：全画布同一时刻只搬一个视频（串行队列），object URL
   缓存最多留 3 个（LRU 淘汰并 revoke），避免多视频同时拉取挤爆
   action 通道、连累画布状态同步（getState）——上一轮实报「播放后
   整个画布变加载失败」正是 getState 失败被全屏失败态接管，本轮
   已把全屏失败限定为「从未成功加载过」时才出现（见 App 组件）。 */
const MEDIA_CHUNK_BYTES = 3_000_000;
const MEDIA_CACHE_MAX = 3;
const mediaObjectUrlCache = new Map<string, Promise<string>>();
// 全局串行闸：同一时刻只允许一个视频在分块搬运，后来的排队等待。
// 分块请求和画布状态同步（getState）走同一条 action 通道，多路并发
// 曾把通道挤到 getState 失败、整页被失败态接管；串行后通道压力
// 恒定为一路，播放失败也只影响发起播放的那个节点。
let mediaLoadGate: Promise<void> = Promise.resolve();

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error(`${label}超时（${Math.round(ms / 1000)} 秒）`)), ms);
    p.then(
      (v) => { window.clearTimeout(t); resolve(v); },
      (e) => { window.clearTimeout(t); reject(e instanceof Error ? e : new Error(String(e))); },
    );
  });
}

// 经 action 通道逐块取回媒体字节并拼成本地 object URL（按 blobKey 缓存，
// 同一视频多处渲染/重复点播只搬一次；缓存最多留 MEDIA_CACHE_MAX 个，
// 淘汰最久未用的并 revoke 其 object URL，避免整页生命周期里攒下多个
// 完整视频的内存副本）。搬运经全局串行闸排队；每块 45 秒超时，整体
// 由调用方再套总超时；字节总数与服务端声明对不上直接判失败，不拼
// 残缺文件。拼完即释放分块数组引用，字节只留在 Blob 里一份。
async function loadMediaObjectUrl(
  blobKey: string,
  fallbackContentType: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<string> {
  const cached = mediaObjectUrlCache.get(blobKey);
  if (cached) {
    // LRU 触碰：移到队尾，成为最近使用
    mediaObjectUrlCache.delete(blobKey);
    mediaObjectUrlCache.set(blobKey, cached);
    return cached;
  }
  const task = (async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const prev = mediaLoadGate;
    mediaLoadGate = prev.then(() => gate);
    await prev;
    try {
      const chunks: Uint8Array[] = [];
      let total = -1;
      let loaded = 0;
      for (let offset = 0; ; offset += MEDIA_CHUNK_BYTES) {
        const part = await withTimeout(
          api.getMediaChunk({ blobKey, offset, length: MEDIA_CHUNK_BYTES }),
          45_000,
          "读取视频数据",
        );
        if (total < 0) total = part.totalBytes;
        const bytes = base64ToUint8(part.dataBase64);
        if (bytes.length === 0) break;
        chunks.push(bytes);
        loaded += bytes.length;
        onProgress?.(loaded, total);
        if (loaded >= total) break;
      }
      if (total <= 0 || loaded !== total) {
        throw new Error(`视频数据不完整（收到 ${loaded} / ${total} 字节）`);
      }
      const blob = new Blob(chunks as BlobPart[], { type: fallbackContentType || "video/mp4" });
      chunks.length = 0;
      return URL.createObjectURL(blob);
    } finally {
      release();
    }
  })();
  mediaObjectUrlCache.set(blobKey, task);
  while (mediaObjectUrlCache.size > MEDIA_CACHE_MAX) {
    const oldest = mediaObjectUrlCache.keys().next().value as string | undefined;
    if (oldest === undefined || oldest === blobKey) break;
    const evicted = mediaObjectUrlCache.get(oldest);
    mediaObjectUrlCache.delete(oldest);
    if (evicted) void evicted.then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
  }
  task.catch(() => { if (mediaObjectUrlCache.get(blobKey) === task) mediaObjectUrlCache.delete(blobKey); });
  return task;
}

function invalidateMediaObjectUrl(blobKey: string) {
  const cached = mediaObjectUrlCache.get(blobKey);
  mediaObjectUrlCache.delete(blobKey);
  if (cached) void cached.then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
}

// 下载走同一条备用通道：先取本地 object URL 再触发下载；通道失败时退回
// 直连地址（浏览器原生下载对 Range 的要求比在线播放低，是最后兜底）。
async function downloadMediaFile(node: { blobKey?: string; url?: string; contentType?: string; title: string }) {
  const ext = node.contentType?.includes("mp4") ? "mp4"
    : node.contentType?.includes("jpeg") || node.contentType?.includes("jpg") ? "jpg"
      : node.contentType?.includes("png") ? "png"
        : node.contentType?.includes("webp") ? "webp"
          : node.contentType?.startsWith("audio/") ? "mp3"
            : (node.blobKey?.split(".").pop() ?? "bin");
  const filename = `${node.title.replace(/[\\/:*?"<>|]/g, "_")}.${ext}`;
  const trigger = (href: string) => {
    const a = document.createElement("a");
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  if (node.blobKey) {
    try {
      trigger(await loadMediaObjectUrl(node.blobKey, node.contentType ?? "video/mp4"));
      return;
    } catch { /* 通道失败 → 直连兜底 */ }
  }
  if (node.url) trigger(node.url);
}

type NodeType = CanvasNode["type"];
type Panel = "assets" | "layers" | "toolbox" | "search" | "history" | "usage" | "prompts" | "shortcuts" | "projects" | null;

const CAMERAS = ["无", "固定机位", "缓慢推近", "缓慢拉远", "左右摇移", "环绕主体", "跟拍主体", "升降镜头", "手持跟随"];
const SKILLS: { name: string; template: string }[] = [
  { name: "/找素材", template: "/找素材 " },
  { name: "/视频反解", template: "帮我反解一条参考视频的创作方法：拆出它的钩子、镜头语言、节奏和可复用的提示词结构，整理成文本节点放到画布上。" },
  { name: "/创作分镜", template: "根据我的想法创作分镜：先写分镜脚本文本节点，再为每个镜头生成分镜图节点并连线。我的想法是：" },
  { name: "/剧本开发", template: "帮我开发一个短视频剧本：包含开场钩子、冲突推进、结尾反转或引导，写成文本节点放到画布上。题材是：" },
  { name: "/剧情短片", template: "帮我做一条剧情短片的完整方案：剧本、角色参考图、分镜图和视频节点依次建好并连线。故事想法是：" },
];
const NODE_META: Record<NodeType, { label: string; icon: typeof Type; w: number }> = {
  text: { label: "文本", icon: Type, w: 340 },
  image: { label: "图片", icon: ImageIcon, w: 320 },
  video: { label: "视频", icon: Video, w: 340 },
  audio: { label: "音频", icon: AudioLines, w: 300 },
  subject: { label: "图片", icon: UserRound, w: 300 },
  note: { label: "文本", icon: StickyNote, w: 220 },
  timeline: { label: "文本", icon: Clapperboard, w: 380 },
  config: { label: "生成配置", icon: Settings2, w: 340 },
  panorama: { label: "图片", icon: Globe, w: 360 },
  director: { label: "文本", icon: Box, w: 340 },
  group: { label: "分组", icon: Layers, w: 520 },
};

// 浮动菜单定位：优先放在点击点右下方；下方/右方放不下时翻转到点击点上方/收进视口，始终留 8px 边距不被裁切
function clampMenuPos(sx: number, sy: number, w: number, h: number) {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  let top = sy;
  if (top + h > vh - 8) top = sy - h;
  if (top + h > vh - 8) top = vh - h - 8;
  return {
    left: Math.max(8, Math.min(sx, vw - w - 8)),
    top: Math.max(8, top),
  };
}

// ---- 整理画布：按连线关系从左到右分层布局（与服务端 actions.ts 的同名实现保持一致） ----
// 规则：无上游的源节点在最左列，下游按最长路径深度逐列向右；互不相连的工作流
// （连通分量）上下分块、块间留大间隔；列内按邻居重心（barycenter）多轮排序减少
// 连线交叉，并向邻居重心对齐 y；无连线的孤立节点单独成块排在所有工作流下方；
// 分组节点与成员作为一个整体单元平移，内部相对位置不变。
function estimateNodeHeight(n: CanvasNode): number {
  if (n.type === "group") return 460;
  if (n.type === "image" || n.type === "video" || n.type === "subject" || n.type === "panorama") {
    const aspect = n.ratio === "portrait" ? 9 / 16 : n.ratio === "square" ? 1 : 16 / 9;
    return 24 + Math.round(n.w / aspect) + 12;
  }
  if (n.type === "text" || n.type === "note" || n.type === "timeline" || n.type === "director") return 180;
  return 110; // audio / config
}

type LayoutUnit = {
  key: string;
  memberIds: string[];
  minX: number;
  minY: number;
  w: number;
  h: number;
  newX: number;
  newY: number;
};

function layoutCanvasByEdges(nodes: CanvasNode[], edges: CanvasEdge[]): Map<string, { x: number; y: number }> {
  const result = new Map<string, { x: number; y: number }>();
  if (!nodes.length) return result;
  const COL_GAP = 140;
  const ROW_GAP = 44;
  const BLOCK_GAP = 140;
  const ORIGIN_X = 60;
  const ORIGIN_Y = 60;

  // 分组：成员与分组框归为同一单元
  const unitKeyOf = new Map<string, string>();
  for (const n of nodes) {
    if (n.type !== "group") continue;
    try {
      const members = JSON.parse(n.sceneJson ?? "[]") as string[];
      for (const mid of members) unitKeyOf.set(mid, n.id);
    } catch { /* sceneJson 损坏时按独立节点处理 */ }
  }
  const units = new Map<string, LayoutUnit>();
  for (const n of nodes) {
    const key = unitKeyOf.get(n.id) ?? n.id;
    let u = units.get(key);
    if (!u) {
      u = { key, memberIds: [], minX: n.x, minY: n.y, w: 0, h: 0, newX: 0, newY: 0 };
      units.set(key, u);
    }
    u.memberIds.push(n.id);
  }
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  for (const u of units.values()) {
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of u.memberIds) {
      const n = nodeById.get(id);
      if (!n) continue;
      u.minX = Math.min(u.minX, n.x);
      u.minY = Math.min(u.minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + estimateNodeHeight(n));
    }
    u.w = Math.max(1, maxX - u.minX);
    u.h = Math.max(1, maxY - u.minY);
  }

  // 单元级边（去掉组内边与自环、去重）
  const unitEdges: { from: string; to: string }[] = [];
  const seenPair = new Set<string>();
  for (const e of edges) {
    const from = unitKeyOf.get(e.from) ?? e.from;
    const to = unitKeyOf.get(e.to) ?? e.to;
    if (from === to || !units.has(from) || !units.has(to)) continue;
    const pair = `${from}->${to}`;
    if (seenPair.has(pair)) continue;
    seenPair.add(pair);
    unitEdges.push({ from, to });
  }
  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  for (const u of units.values()) { preds.set(u.key, []); succs.set(u.key, []); }
  for (const e of unitEdges) {
    preds.get(e.to)?.push(e.from);
    succs.get(e.from)?.push(e.to);
  }
  const connected = new Set<string>();
  for (const e of unitEdges) { connected.add(e.from); connected.add(e.to); }

  // 连通分量（无向）
  const compOf = new Map<string, number>();
  const components: string[][] = [];
  for (const u of units.values()) {
    if (!connected.has(u.key) || compOf.has(u.key)) continue;
    const comp: string[] = [];
    const queue = [u.key];
    compOf.set(u.key, components.length);
    while (queue.length) {
      const cur = queue.pop();
      if (!cur) break;
      comp.push(cur);
      for (const nb of [...(preds.get(cur) ?? []), ...(succs.get(cur) ?? [])]) {
        if (!compOf.has(nb)) { compOf.set(nb, components.length); queue.push(nb); }
      }
    }
    components.push(comp);
  }
  // 保持大致原有上下顺序：按分量当前最小 y 排序
  components.sort((a, b) => {
    const minY = (keys: string[]) => Math.min(...keys.map((k) => units.get(k)?.minY ?? 0));
    return minY(a) - minY(b);
  });

  let cursorY = ORIGIN_Y;
  let contentMaxX = ORIGIN_X;

  for (const comp of components) {
    // 深度 = 最长路径（迭代松弛，环路时以单元数封顶）
    const depth = new Map<string, number>(comp.map((k) => [k, 0]));
    for (let i = 0; i < comp.length; i++) {
      let changed = false;
      for (const e of unitEdges) {
        if (!depth.has(e.from) || !depth.has(e.to)) continue;
        const want = (depth.get(e.from) ?? 0) + 1;
        if (want > (depth.get(e.to) ?? 0)) { depth.set(e.to, want); changed = true; }
      }
      if (!changed) break;
    }
    const maxDepth = Math.max(...comp.map((k) => depth.get(k) ?? 0));
    const columns: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
    for (const k of comp) columns[depth.get(k) ?? 0]?.push(k);
    // 初始列内顺序：按当前重心 y
    const centerY = (k: string) => (units.get(k)?.minY ?? 0) + (units.get(k)?.h ?? 0) / 2;
    for (const col of columns) col.sort((a, b) => centerY(a) - centerY(b));
    // barycenter 多轮迭代（左右交替扫描），减少连线交叉
    for (let iter = 0; iter < 8; iter++) {
      const forward = iter % 2 === 0;
      const order = columns.map((_, i) => i);
      if (!forward) order.reverse();
      for (const ci of order) {
        const col = columns[ci];
        if (!col || col.length < 2) continue;
        const neighborCol = forward ? columns[ci - 1] : columns[ci + 1];
        if (!neighborCol) continue;
        const indexInNeighbor = new Map(neighborCol.map((k, i) => [k, i]));
        const keyOf = (k: string, fallback: number) => {
          const neighbors = (forward ? preds.get(k) : succs.get(k)) ?? [];
          const idx = neighbors.map((nb) => indexInNeighbor.get(nb)).filter((v): v is number => v !== undefined);
          return idx.length ? idx.reduce((s, v) => s + v, 0) / idx.length : fallback;
        };
        const keyed = col.map((k, i) => ({ k, key: keyOf(k, i), i }));
        keyed.sort((a, b) => a.key - b.key || a.i - b.i);
        columns[ci] = keyed.map((x) => x.k);
      }
    }
    // 列 x：按每列最大单元宽累计
    const colX: number[] = [];
    {
      let x = ORIGIN_X;
      for (const col of columns) {
        colX.push(x);
        x += Math.max(...col.map((k) => units.get(k)?.w ?? 0)) + COL_GAP;
      }
      contentMaxX = Math.max(contentMaxX, x - COL_GAP);
    }
    // 列内 y：先顺序堆叠，再多轮向邻居重心对齐 + 去重叠
    const yOf = new Map<string, number>();
    for (const col of columns) {
      let y = 0;
      for (const k of col) {
        yOf.set(k, y);
        y += (units.get(k)?.h ?? 0) + ROW_GAP;
      }
    }
    const resolveOverlap = (col: string[]) => {
      let minY = 0;
      for (const k of col) {
        const y = Math.max(yOf.get(k) ?? 0, minY);
        yOf.set(k, y);
        minY = y + (units.get(k)?.h ?? 0) + ROW_GAP;
      }
    };
    for (let pass = 0; pass < 4; pass++) {
      for (let ci = 0; ci < columns.length; ci++) {
        const col = columns[ci];
        if (!col) continue;
        for (const k of col) {
          const ps = (preds.get(k) ?? []).filter((p) => depth.get(p) === ci - 1);
          if (!ps.length) continue;
          const target = ps.reduce((s, p) => s + (yOf.get(p) ?? 0) + (units.get(p)?.h ?? 0) / 2, 0) / ps.length - (units.get(k)?.h ?? 0) / 2;
          yOf.set(k, target);
        }
        resolveOverlap(col);
      }
      for (let ci = columns.length - 1; ci >= 0; ci--) {
        const col = columns[ci];
        if (!col) continue;
        for (const k of col) {
          const ss = (succs.get(k) ?? []).filter((s) => depth.get(s) === ci + 1);
          if (!ss.length) continue;
          const target = ss.reduce((s, p) => s + (yOf.get(p) ?? 0) + (units.get(p)?.h ?? 0) / 2, 0) / ss.length - (units.get(k)?.h ?? 0) / 2;
          const cur = yOf.get(k) ?? 0;
          yOf.set(k, cur + (target - cur) / 2);
        }
        resolveOverlap(col);
      }
    }
    // 归一化：分量整体上移到块顶，消除对齐 pass 留下的顶部空当
    let minCompY = Infinity;
    for (const col of columns) for (const k of col) minCompY = Math.min(minCompY, yOf.get(k) ?? 0);
    if (Number.isFinite(minCompY) && minCompY !== 0) {
      for (const col of columns) for (const k of col) yOf.set(k, (yOf.get(k) ?? 0) - minCompY);
    }
    let compHeight = 0;
    for (const col of columns) {
      for (const k of col) compHeight = Math.max(compHeight, (yOf.get(k) ?? 0) + (units.get(k)?.h ?? 0));
    }
    for (let ci = 0; ci < columns.length; ci++) {
      for (const k of columns[ci] ?? []) {
        const u = units.get(k);
        if (!u) continue;
        u.newX = colX[ci] ?? ORIGIN_X;
        u.newY = cursorY + (yOf.get(k) ?? 0);
      }
    }
    cursorY += compHeight + BLOCK_GAP;
  }

  // 孤立单元：单独成块，排在所有工作流下方，整齐网格排列
  const isolated = [...units.values()].filter((u) => !connected.has(u.key));
  if (isolated.length) {
    isolated.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
    const maxRowW = Math.max(contentMaxX - ORIGIN_X, 900);
    let x = ORIGIN_X;
    let y = cursorY;
    let rowH = 0;
    for (const u of isolated) {
      if (x > ORIGIN_X && x + u.w > ORIGIN_X + maxRowW) {
        x = ORIGIN_X;
        y += rowH + ROW_GAP;
        rowH = 0;
      }
      u.newX = x;
      u.newY = y;
      x += u.w + ROW_GAP;
      rowH = Math.max(rowH, u.h);
    }
  }

  for (const u of units.values()) {
    const dx = u.newX - u.minX;
    const dy = u.newY - u.minY;
    for (const id of u.memberIds) {
      const n = nodeById.get(id);
      if (n) result.set(id, { x: Math.round(n.x + dx), y: Math.round(n.y + dy) });
    }
  }
  return result;
}

const CAMERA_BODIES = ["ARRI Alexa 35", "RED V-Raptor", "Sony Venice 2", "Canon EOS R5", "iPhone 16 Pro", "胶片机 35mm"];
const LENSES = ["定焦镜头", "变焦镜头", "广角镜头", "长焦镜头", "微距镜头", "变形宽银幕镜头"];
const FOCALS = ["14mm", "24mm", "35mm", "50mm", "85mm", "135mm"];
const APERTURES = ["f/1.4", "f/2.8", "f/4", "f/5.6", "f/8", "f/11"];
export function cameraPromptSuffix(node: CanvasNode): string {
  if (!node.cameraOn) return "";
  return `, shot on ${node.cameraBody ?? CAMERA_BODIES[0]}, ${node.lens ?? LENSES[0]}, ${node.focal ?? "35mm"} focal length, aperture ${node.aperture ?? "f/2.8"}, cinematic depth of field`;
}

const PROMPT_LIBRARY: { title: string; tag: string; prompt: string }[] = [
  { title: "电影感人像", tag: "人像", prompt: "cinematic portrait, soft window light, shallow depth of field, 85mm lens, natural skin texture, muted teal and orange grade" },
  { title: "赛博朋克夜景", tag: "场景", prompt: "cyberpunk city street at night, neon signs reflecting on wet pavement, rain haze, cinematic wide shot" },
  { title: "产品广告图", tag: "产品", prompt: "premium product photography on clean studio background, dramatic rim lighting, floating composition, advertising quality" },
  { title: "国风水墨", tag: "风格", prompt: "Chinese ink wash painting style, misty mountains, lone figure on a boat, lots of negative space, elegant brush strokes" },
  { title: "治愈田园", tag: "场景", prompt: "cozy countryside cottage at golden hour, wildflower field, warm sunlight, storybook illustration style" },
  { title: "科技发布会", tag: "产品", prompt: "futuristic tech product launch stage, dark background, single spotlight, holographic UI elements, sleek minimal design" },
  { title: "美食特写", tag: "美食", prompt: "overhead food photography, steam rising, vibrant colors, rustic wooden table, natural light, magazine quality" },
  { title: "角色三视图", tag: "角色", prompt: "TURNAROUND LAYOUT (mandatory, exactly this composition): a single wide horizontal character reference sheet with exactly four depictions of the SAME character arranged left to right: (1) LEFT PANEL occupying about one third of the image width: a LARGE CLOSE-UP portrait — for a human character a front-facing face close-up, for a pet or animal character a large front-facing head-and-face close-up with the head big and clearly visible; (2) front full-body standing view; (3) strict side-profile full-body standing view; (4) back full-body standing view. All four depictions are the same individual character: identical face and facial features, identical fur or hair color and pattern, identical outfit design and colors, identical accessories. Neutral standing pose, limbs relaxed and hanging naturally at the sides, full body fully visible, feet and paws not cropped. Plain clean light-gray to white background, even soft lighting, no scenery, no props. No text, no labels, no watermark, no extra characters. Style follows the character description (anime or photorealistic as described)" },
  { title: "短视频封面", tag: "封面", prompt: "eye-catching vertical cover image, bold composition, subject looking at camera, high contrast, space at top for title text" },
];

const BUILTIN_SKILLS: { id: string; name: string; desc: string; content: string }[] = [
  { id: "builtin-core", name: "core · 通用创作", desc: "通用总控：判断产物类型，选最短路径落节点", content: "先判断要文本、图片还是视频，再选最短路径：每个产物一个节点、标题可引用、上下游连线；提示词按「主体+动作+场景+光线+镜头+风格」结构写。" },
  { id: "builtin-workflow", name: "workflow · 创作工作流", desc: "端到端链路：想法→剧本→角色图→分镜图→视频", content: "顺序：想法 → 剧本/分镜（先在聊天里完整给出，不建文本节点）→ 角色参考图 → 分镜图片 → 视频，媒体节点逐级连线，标题带步骤序号；超出单次生成上限的节点先建好待生成。" },
  { id: "builtin-script", name: "script · 剧本开发", desc: "短视频剧本：钩子、冲突、反转，口语化台词", content: "3 秒钩子、冲突推进、信息增量、结尾反转或引导；台词单句不超过 20 字，标注时长与画面；完整剧本直接在聊天里给出，不建文本节点（除非用户明确要求放到画布）。" },
  { id: "builtin-image", name: "image · 图片生成", desc: "单图生成：结构化英文生图提示词", content: "提示词结构：主体细节、场景、光线、构图/景别、风格、画质词，负面约束（no text, no watermark）写尾部；建图片节点并自动生成。" },
  { id: "builtin-image-storyboard", name: "image-storyboard · 分镜图", desc: "分镜脚本 + 逐镜分镜图，角色场景连贯", content: "先在聊天里给出分镜脚本（镜号/景别/画面/台词/运镜），再逐镜建图片节点并连线，提示词重复角色与场景关键特征。" },
  { id: "builtin-image-character-sheet", name: "image-character-sheet · 角色设定图", desc: "角色定妆：设定在聊天给出 + 三视图参考图", content: "角色外观设定先在聊天里写清，再建三视图图片节点：四联版式——横版宽图从左到右为左侧约三分之一宽的大近景照（人物为正面面部特写、宠物为头部/面部大近景）、正面全身、正侧面全身、背面全身，同一角色外观特征完全一致，中性站姿、全身完整不裁切，浅色纯背景、无道具、无文字标签，风格跟随描述不写死动漫风；版式模板由系统逐字注入实际生图提示词；后续镜头引用三视图保持一致。" },
  { id: "builtin-video", name: "video · 视频生成", desc: "视频生成总控：动作+场景+运镜提示词", content: "中文提示词按「主体动作（起止状态）+场景+运镜+氛围+节奏」写，动作单一明确；建视频节点自动生成，有参考图时连线并可设首帧。" },
  { id: "builtin-video-single-shot", name: "video-single-shot · 单镜头视频", desc: "一镜到底：起止画面与运镜路径明确", content: "一个连续镜头完成叙事：起始画面、主体运动轨迹、镜头运动、结束画面写进提示词，不切镜，只建 1 个视频节点。" },
  { id: "builtin-video-multi-shot", name: "video-multi-shot · 多镜头视频", desc: "短多镜头拆镜：逐镜视频节点，风格一致", content: "先分镜文本拆镜，再逐镜建视频节点，角色/场景/光线一致；单次自动生成第 1 条，其余建好待生成。分工：总时长超过约 10 秒、需要多片段逐段生成再拼接成完整长片的，走 video-long-form 长视频生成 Skill。" },
  { id: "builtin-video-long-form", name: "video-long-form · 长视频生成", desc: "多片段长视频成片：三视图定角色+分镜表+逐段生成+自动合成", content: "长视频成片流程（>约10秒、多片段拼接）：硬限制先说明（单条约10秒、每条消息最多6条/单批约60秒，超60秒分批、等用户说继续）；开工先换算总时长→条数/批次。先生成主角三视图定角色（四联版式），角色锁定词逐字复用不缩写（脸→眼睛→眉鼻唇→头发→左右特征→上身→下身→鞋→材质，颜色写RGB范围）。先在聊天里完整给出分镜表（每幕：场景/动作/机位/接点判定 续/切/匹配/搭桥/路线/声音/首帧图状态）并存入项目状态，不自动建分镜文本节点，确认后逐段生成。默认每段先生成分镜首帧图（第1段用三视图+原始参考，第2段起加上段尾帧，尾帧只是软参考、不是首帧，禁止声称首帧锁定），核对过关才生成视频；同场景同机位续走可无首帧图。每段提示词三段式：参考图清单/保留项（角色全文逐字复述+禁止清单）/只写唯一新变化。严格按幕顺序逐条生成不并行，全部片段完成后自动按顺序合成一个完整视频新节点（标注总时长与段数）；多批每批先合成、全部完成再合成总片。汇报用结构化 Markdown：幕次与接点判定、规格、每段传图清单、漂移与修复、自检结果、已知限制。用户表达长视频意图时 Agent 会自动调用本 Skill，无需手动勾选。" },
  { id: "builtin-video-extension", name: "video-extension · 视频延展", desc: "基于选中节点续写下一段，保持衔接", content: "引用选中节点与上游，续写下一段动作或换角度重拍同一主体，新视频节点从原节点连线；未选中时先请用户选中。" },
  { id: "builtin-video-editing", name: "video-editing · 视频剪辑", desc: "复用已有片段编排顺序与转场", content: "把已有图片/视频按叙事顺序整理连线，给出时长与转场建议；优先复用已有媒体，缺镜头才补建。" },
  { id: "builtin-audio", name: "audio · 音频", desc: "对白/旁白文案与 BGM、音效方案", content: "台词旁白（语气/停顿/时长）与 BGM、音效需求直接在聊天里给出；音频文件需上传到音频节点。" },
  { id: "builtin-organize", name: "organize · 画布整理", desc: "重新排布节点、补连线、规范标题", content: "按连线关系从左到右分层排布节点（必然执行整理）：源节点在左、下游逐列向右，不同工作流上下分块，孤立节点单独成块；补齐明显缺失连线；只整理不生成、不删除。" },
  { id: "builtin-materials", name: "materials · 找素材", desc: "检索资产库/项目节点/网络图片，候选点选插入画布", content: "找现成素材而不是生成：三路检索列出带来源的候选，点选或说「都放上去/前3张放上去」插入；网络图片下载转存并标注来源，搜不到如实说，不用生成图冒充。" },
];

let uidCounter = 0;
function uid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}_${Date.now().toString(36)}${uidCounter}${Math.random().toString(36).slice(2, 6)}`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.includes(",") ? (result.split(",")[1] ?? "") : result);
    };
    reader.onerror = () => reject(new Error("文件读取失败"));
    reader.readAsDataURL(file);
  });
}

// 在页面端加载一张图。不要用 img.decode()：它在部分客户端 WebView 里
// 会对能正常显示的图也直接拒绝，抛出浏览器原始英文报错
// "The source image cannot be decoded."——这个报错曾被原样写进节点，
// 看起来像生成服务解码失败，实际上请求根本没发到服务端。用与缩略图
// 渲染相同的 load 事件路径：缩略图能显示出来，这里就能加载出来。
// 失败时抛中文错误并点名图片，明确是页面端读取失败、还没发给服务端。
function loadImageElement(url: string, title?: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => {
      reject(new Error(`页面端读取图片${title ? `《${title}》` : ""}超时（图片没有加载出来），请刷新页面后重试；这一步在页面本地，图片还没有发给服务端`));
    }, 20000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`页面端读取图片${title ? `《${title}》` : ""}失败（图片没有加载出来），请刷新页面或重新生成这张图后再试；这一步在页面本地，图片还没有发给服务端`));
    };
    img.src = url;
  });
}

async function imageUrlToJpegBase64(url: string, title?: string): Promise<string> {
  const img = await loadImageElement(url, title);
  // 守卫：图片未真正解码出画面（尺寸异常）时宁可在这里报错，也不要把
  // 1x1/空画布之类的坏数据发给服务端，最后变成一句看不懂的解码失败。
  if (img.naturalWidth < 64 || img.naturalHeight < 64) {
    throw new Error(`参考图${title ? `《${title}》` : ""}加载异常（图片未完整加载或尺寸过小），请刷新页面或重新生成这张图后再试`);
  }
  const scale = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight, 1));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(img.naturalWidth * scale));
  c.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const g = c.getContext("2d");
  if (!g) throw new Error("参考图处理失败");
  g.drawImage(img, 0, 0, c.width, c.height);
  const b64 = c.toDataURL("image/jpeg", 0.85).split(",")[1] ?? "";
  if (b64.length < 2000) {
    throw new Error(`参考图${title ? `《${title}》` : ""}处理异常（导出的数据不完整），请重新生成或更换这张图后再试`);
  }
  return b64;
}

// 参考图的发送方式：节点有服务端原图（blobKey）时只报节点 id、不传
// 字节（dataBase64 传空串），服务端按 blobKey 直读原图转码——页面端
// 导出既慢又脆弱（decode/画布导出在部分 WebView 里会失败），不该成为
// 生成的必经之路。没有 blobKey 的少数节点才回退到页面端导出兜底。
async function refPayloadForNode(n: CanvasNode): Promise<{ nodeId: string; title: string; dataBase64: string }> {
  if (n.blobKey) return { nodeId: n.id, title: n.title, dataBase64: "" };
  if (!n.url) throw new Error(`《${n.title}》还没有图片可用作参考`);
  return { nodeId: n.id, title: n.title, dataBase64: await imageUrlToJpegBase64(n.url, n.title) };
}

/* ================= @ 艾特参考：引用序列、编号与解析 =================
   引用序列 = 连入本节点的上游可引用节点（按连线顺序），视频节点再补选定的首/尾帧；
   按类型分别编号：图片1/图片2、视频1、音频1、文本1。提示词里的 @标签 与序列一一对应，
   生成时按编号真实映射（图片作参考图、视频抽关键帧、音频仅文字说明、文本拼入上下文）。
   @ 只能引用这条序列里的节点：未连入本节点的画布节点不出现在 @ 选择器里、没有编号，
   断开连线后对应 @标签随即失效。参考行、@ 选择器与生成映射共用同一条序列。 */

type MentionKind = "image" | "video" | "audio" | "text";
const MENTION_KIND_LABEL: Record<MentionKind, string> = { image: "图片", video: "视频", audio: "音频", text: "文本" };

export type MentionRef = {
  node: CanvasNode;
  kind: MentionKind;
  index: number;
  label: string;
  upstream: boolean;
};

function mentionKindOf(node: CanvasNode): MentionKind | null {
  if (node.type === "image" || node.type === "subject" || node.type === "panorama") return node.url ? "image" : null;
  if (node.type === "video") return node.url ? "video" : null;
  if (node.type === "audio") return node.url ? "audio" : null;
  if (node.type === "text" || node.type === "note" || node.type === "timeline" || node.type === "director") {
    return (node.text ?? "").trim() || (node.prompt ?? "").trim() ? "text" : null;
  }
  return null;
}

function buildMentionRefs(target: CanvasNode, allNodes: CanvasNode[], edges: CanvasEdge[]): MentionRef[] {
  const seq: CanvasNode[] = [];
  const push = (n?: CanvasNode) => {
    if (n && mentionKindOf(n) && !seq.some((x) => x.id === n.id)) seq.push(n);
  };
  for (const e of edges) {
    if (e.to === target.id) push(allNodes.find((n) => n.id === e.from));
  }
  if (target.type === "video") {
    push(allNodes.find((n) => n.id === target.refFirst));
    push(allNodes.find((n) => n.id === target.refLast));
  }
  const counters: Record<string, number> = {};
  return seq.map((node) => {
    const kind = mentionKindOf(node) as MentionKind;
    counters[kind] = (counters[kind] ?? 0) + 1;
    const index = counters[kind] as number;
    return {
      node,
      kind,
      index,
      label: `${MENTION_KIND_LABEL[kind]}${index}`,
      upstream: edges.some((e) => e.from === node.id && e.to === target.id),
    };
  });
}

const MENTION_TOKEN_RE = /@(图片|视频|音频|文本)(\d+)/g;

function parseMentionTokens(prompt: string): { label: string; kind: MentionKind; index: number }[] {
  const out: { label: string; kind: MentionKind; index: number }[] = [];
  for (const m of prompt.matchAll(MENTION_TOKEN_RE)) {
    const kindWord = m[1] ?? "";
    const kind = (Object.keys(MENTION_KIND_LABEL) as MentionKind[]).find((k) => MENTION_KIND_LABEL[k] === kindWord);
    if (!kind) continue;
    out.push({ label: `${kindWord}${m[2] ?? ""}`, kind, index: Number(m[2] ?? 0) });
  }
  return out;
}

/* 浮层点外关闭 hook：open 时监听文档 pointerdown 与 Esc，点击 root 外或按 Esc 调 onClose */
function useOutsideClose<T extends HTMLElement>(open: boolean, onClose: () => void) {
  const ref = useRef<T>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open ]);
  return ref;
}

/* 生成面板提示词输入框：输入 @ 弹出参考选择器，只列已连入本节点的上游参考
   （与参考行、生成映射同一条引用序列），键盘可选；未连入的节点不出现、不会自动连线。
   已插入的 @标签 在输入框内高亮显示，失效标签标红并在下方给出引用状态条。 */
function MentionPromptInput(props: {
  value: string;
  onChange: (value: string) => void;
  target: CanvasNode;
  allNodes: CanvasNode[];
  edges: CanvasEdge[];
  ariaLabel: string;
  placeholder: string;
  rows?: number;
}) {
  const { value, target } = props;
  const refs = useMemo(() => buildMentionRefs(target, props.allNodes, props.edges), [target, props.allNodes, props.edges]);
  const refByLabel = useMemo(() => new Map(refs.map((r) => [r.label, r])), [refs]);
  const [menu, setMenu] = useState<{ query: string; start: number } | null>(null);
  const [active, setActive] = useState(0);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const rootRef = useOutsideClose<HTMLDivElement>(Boolean(menu), () => setMenu(null));

  // @ 候选严格等于引用序列本身：只有已连线（或视频已选定首/尾帧）的参考才有编号、才能被 @；
  // 画布上未连入的节点一律不出现，也不再有「选中自动连线」。
  const candidates = useMemo(() => {
    if (!menu) return [];
    const q = menu.query.trim().toLowerCase();
    return refs
      .filter((r) => !q || r.node.title.toLowerCase().includes(q) || r.label.toLowerCase().includes(q) || MENTION_KIND_LABEL[r.kind].includes(q))
      .slice(0, 12);
  }, [menu, refs]);

  useEffect(() => { setActive(0); }, [menu?.query]);

  const syncMenuFromCaret = (text: string, caret: number) => {
    const before = text.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at < 0) { setMenu(null); return; }
    const seg = before.slice(at + 1);
    if (seg.length > 16 || /[\s@《》]/.test(seg)) { setMenu(null); return; }
    setMenu({ query: seg, start: at });
  };

  const pick = (cand: (typeof candidates)[number]) => {
    if (!menu) return;
    const ta = taRef.current;
    const caret = ta?.selectionStart ?? value.length;
    const insert = `@${cand.label} `;
    const next = value.slice(0, menu.start) + insert + value.slice(caret);
    props.onChange(next);
    setMenu(null);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (el) {
        const pos = menu.start + insert.length;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const tokens = parseMentionTokens(value);
  const tokenChips = tokens.filter((t, i) => tokens.findIndex((x) => x.label === t.label) === i);

  // 高亮背板：与 textarea 同字体/内边距，@标签渲染为高亮块，其余文字与 textarea 同色
  const segments: { text: string; label?: string; valid?: boolean }[] = [];
  {
    let last = 0;
    for (const m of value.matchAll(MENTION_TOKEN_RE)) {
      const idx = m.index ?? 0;
      if (idx > last) segments.push({ text: value.slice(last, idx) });
      const label = `${m[1] ?? ""}${m[2] ?? ""}`;
      segments.push({ text: `@${label}`, label, valid: refByLabel.has(label) });
      last = idx + (m[0]?.length ?? 0);
    }
    if (last < value.length) segments.push({ text: value.slice(last) });
  }

  return (
    <div ref={rootRef} className="relative">
      <div className="relative overflow-hidden rounded-xl bg-[#141415]">
        <div
          ref={backdropRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-3 py-2.5 text-sm leading-relaxed text-zinc-100"
        >
          {segments.map((s, i) => s.label
            ? (
              <span key={i} className={`rounded px-0.5 ${s.valid ? "bg-sky-500/35 text-sky-100" : "bg-red-500/35 text-red-200"}`}>{s.text}</span>
            )
            : <span key={i}>{s.text}</span>)}
          {"\n"}
        </div>
        <textarea
          ref={taRef}
          aria-label={props.ariaLabel}
          {...FIELDS.saveCanvas.canvas.nodes.prompt}
          value={value}
          rows={props.rows ?? 3}
          placeholder={props.placeholder}
          onChange={(e) => {
            props.onChange(e.target.value);
            syncMenuFromCaret(e.target.value, e.target.selectionStart ?? e.target.value.length);
          }}
          onClick={(e) => syncMenuFromCaret(value, e.currentTarget.selectionStart ?? 0)}
          onScroll={(e) => {
            if (backdropRef.current) backdropRef.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onKeyDown={(e) => {
            if (!menu) return;
            if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(candidates.length - 1, a + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
            else if (e.key === "Enter" || e.key === "Tab") {
              const cand = candidates[active];
              if (cand) { e.preventDefault(); e.stopPropagation(); pick(cand); }
            } else if (e.key === "Escape") { e.stopPropagation(); setMenu(null); }
          }}
          className="relative w-full resize-none bg-transparent px-3 py-2.5 text-sm leading-relaxed text-transparent caret-zinc-100 outline-none selection:bg-sky-500/25 placeholder:text-zinc-600"
        />
      </div>

      {menu && (
        <div data-popover className="absolute inset-x-0 bottom-full z-50 mb-1.5 max-h-64 overflow-y-auto rounded-xl border border-zinc-700 bg-[#262628] p-1.5 shadow-2xl" role="listbox" aria-label="选择要引用的参考素材">
          <p className="px-2 pb-1 pt-1 text-[11px] text-zinc-500">引用已连线的参考内容（按连线顺序编号）</p>
          {candidates.length === 0 && (
            <p className="px-2 py-2 text-xs text-zinc-500">
              {refs.length === 0 ? "暂无已连线的参考节点，先把素材节点连线到这里" : "没有匹配的已连线参考节点"}
            </p>
          )}
          {candidates.map((cand, i) => (
            <button
              key={cand.node.id}
              type="button"
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(cand)}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left ${i === active ? "bg-zinc-700" : ""}`}
            >
              {cand.kind === "image" && cand.node.url
                ? <img src={cand.node.url} alt="" className="h-9 w-9 shrink-0 rounded-md object-cover" />
                : cand.kind === "video" && cand.node.url
                  ? <video src={cand.node.url} muted playsInline preload="metadata" className="h-9 w-9 shrink-0 rounded-md bg-black object-cover" />
                  : (
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-zinc-800 text-zinc-400">
                      {cand.kind === "audio" ? <Music size={15} /> : <Type size={15} />}
                    </span>
                  )}
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">{MENTION_KIND_LABEL[cand.kind]}</span>
                  <span className="min-w-0 truncate text-sm text-zinc-100">{cand.node.title}</span>
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-zinc-500">
                  {cand.kind === "video" && "以关键帧作参考，动作模仿为提示词约束 · "}
                  {cand.kind === "audio" && "仅作文字说明参考，不支持音色克隆 / 对口型 · "}
                  {`已连入 · 插入为 @${cand.label}`}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}

      {tokenChips.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {tokenChips.map((t) => {
            const ref = refByLabel.get(t.label);
            if (!ref) {
              return (
                <span key={t.label} className="rounded-full bg-red-950/70 px-2 py-0.5 text-[11px] text-red-300">
                  @{t.label} 已失效：素材未连入本节点，生成时将忽略
                </span>
              );
            }
            return (
              <span key={t.label} className="rounded-full bg-sky-950/70 px-2 py-0.5 text-[11px] text-sky-200">
                @{t.label}《{ref.node.title}》
                {ref.kind === "video" && " · 关键帧参考"}
                {ref.kind === "audio" && " · 仅文字说明"}
                {ref.kind === "text" && " · 内容拼入提示词"}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const stateQuery = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
    // 瞬时失败（服务端忙、通道被占）先在查询层退避重试，别一次失败
    // 就把状态打成 error；配合下面的渲染隔离，同步失败永远不接管
    // 已经加载好的画布。
    retry: 4,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      // 服务端有本地还没采用的新版本（生成完成回写常发生在本地编辑期间）时保持轮询，
      // 否则生成中→完成的最后一次状态变化可能永远等不到下一次刷新。
      if (data.version !== versionRef.current) return 2000;
      if (data.canvas.nodes.some((n) => n.status === "generating")) return 3000;
      // 长视频批次未完成（还有待生成段）时保持低频轮询：getState 服务端
      // 带任务链自愈，链停滞/超时会在轮询里被接力或判失败，不用等用户
      // 再点什么；批次完成或明确失败暂停（blocked）后停轮询。
      const lvp = data.canvas.longVideoProject;
      if (
        lvp && (lvp.status === "generating" || lvp.status === "planning")
        && lvp.segmentNodeIds.some((id) => {
          const n = data.canvas.nodes.find((x) => x.id === id);
          return n && !n.blobKey;
        })
      ) return 5000;
      return false;
    },
  });
  const server = stateQuery.data;
  // 同步失败自动恢复：只要 stateQuery 处于 error，就每 4 秒自动重拉
  // 一次，直到成功为止——不管是首屏失败还是后台同步中断，用户都不
  // 用手动点「重新加载」，画布数据也不会因为一次失败被清掉。
  const stateRefetchRef = useRef(stateQuery.refetch);
  stateRefetchRef.current = stateQuery.refetch;
  const stateIsError = stateQuery.isError;
  useEffect(() => {
    if (!stateIsError) return;
    const t = window.setInterval(() => { void stateRefetchRef.current(); }, 4000);
    return () => window.clearInterval(t);
  }, [stateIsError]);

  const [canvas, setCanvas] = useState<CanvasData>({ nodes: [], edges: [], presets: [], skills: [], background: "dots", materialCandidates: [], materialQuery: "", sessionStates: [] });
  const canvasStateRef = useRef(canvas);
  const [syncTick, setSyncTick] = useState(0);
  useEffect(() => { canvasStateRef.current = canvas; }, [canvas]);
  const [projectName, setProjectName] = useState("未命名项目");
  const versionRef = useRef(0);
  const dirtyRef = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "error">("saved");

  const [view, setView] = useState({ x: 40, y: 20, scale: 1 });
  const [selected, setSelected] = useState<string[]>([]);
  const [hideEdges, setHideEdges] = useState(false);
  const [showMinimap, setShowMinimap] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [contextMenu, setContextMenu] = useState<{ sx: number; sy: number; wx: number; wy: number } | null>(null);
  const [createMenu, setCreateMenu] = useState<{ sx: number; sy: number; wx: number; wy: number } | null>(null);
  const pendingInsertRef = useRef<{ x: number; y: number } | null>(null);
  const [connectMenu, setConnectMenu] = useState<{ fromId: string; sx: number; sy: number; wx: number; wy: number } | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState<{ x: number; y: number } | null>(null);
  const [railTip, setRailTip] = useState<{ label: string; x: number; y: number } | null>(null);
  const [agentOpen, setAgentOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [boxSelect, setBoxSelect] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [toolMode, setToolMode] = useState<"select" | "hand">("select");
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const [mergePanel, setMergePanel] = useState<{ ids: string[] } | null>(null);
  const [mergeDurations, setMergeDurations] = useState<Record<string, number>>({});
  const [refMenuOpen, setRefMenuOpen] = useState(false);
  const [snapGuide, setSnapGuide] = useState<{ x?: number; y?: number }>({});
  const clipboardRef = useRef<{ nodes: CanvasNode[]; edges: CanvasEdge[] } | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const replaceTargetRef = useRef<string | null>(null);
  const refUploadTargetRef = useRef<CanvasNode | null>(null);
  const refFileInputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyRef = useRef<{ past: string[]; future: string[] }>({ past: [], future: [] });
  const [, setHistoryTick] = useState(0);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4200);
  }, []);

  const knownIdsRef = useRef<Set<string> | null>(null);

  const fitToContent = useCallback((nodes: CanvasNode[]) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || nodes.length === 0) return;
    // 包围盒要算上节点左右连线端口的外伸（约 14px）与安全边距，否则窄屏
    // fit 后最左/右列节点的端口仍会被画布边缘裁掉、点不到；缩放下限也要
    // 足够小，否则节点 spread 很宽时 fit 不下、必然溢出。
    const minX = Math.min(...nodes.map((n) => n.x)) - 28;
    const minY = Math.min(...nodes.map((n) => n.y));
    const maxX = Math.max(...nodes.map((n) => n.x + n.w)) + 28;
    const maxY = Math.max(...nodes.map((n) => n.y + 380));
    const scale = Math.min(1, (rect.width - 96) / Math.max(1, maxX - minX), (rect.height - 96) / Math.max(1, maxY - minY));
    const clamped = Math.max(0.02, scale);
    setView({
      scale: clamped,
      x: (rect.width - (maxX - minX) * clamped) / 2 - minX * clamped,
      y: Math.max(16, (rect.height - (maxY - minY) * clamped) / 2 - minY * clamped),
    });
  }, []);

  // 采用服务端状态（Agent/生成完成后），本地有未保存编辑时不覆盖；
  // 但本地编辑只是暂缓采用：保存完成后必须重试采用，否则生成完成回写会被
  // 「当时正好在编辑」永久挡住（生成中→完成的状态变化还会同时停掉轮询），
  // 表现为生成完不显示、刷新才出现。
  useEffect(() => {
    if (!server) return;
    if (server.version === versionRef.current) return;
    if (dirtyRef.current) {
      const t = setTimeout(() => setSyncTick((x) => x + 1), 700);
      return () => clearTimeout(t);
    }
    {
      versionRef.current = server.version;
      canvasStateRef.current = server.canvas;
      setCanvas(server.canvas);
      setProjectName(server.name);
      const ids = new Set(server.canvas.nodes.map((n) => n.id));
      if (knownIdsRef.current === null) {
        // 首次打开：适配全部节点到可见区域
        requestAnimationFrame(() => fitToContent(server.canvas.nodes));
        setTimeout(() => fitToContent(server.canvas.nodes), 350);
      } else {
        // Agent 新建的节点：自动定位过去，确保立刻可见
        const fresh = server.canvas.nodes.filter((n) => !knownIdsRef.current?.has(n.id));
        const first = fresh[0];
        if (first) {
          requestAnimationFrame(() => {
            const rect = canvasRef.current?.getBoundingClientRect();
            if (!rect) return;
            setView((v) => ({
              ...v,
              x: rect.width / 2 - (first.x + first.w / 2) * v.scale,
              y: rect.height / 2 - (first.y + 160) * v.scale,
            }));
            setSelected(fresh.map((n) => n.id));
          });
        }
      }
      knownIdsRef.current = ids;
    }
  }, [server, fitToContent, syncTick]);

  const scheduleSave = useCallback(
    (next: CanvasData, name: string) => {
      dirtyRef.current = true;
      setSaveState("saving");
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(async () => {
        // 这份待保存画布已被更新的本地状态（尤其是刚采用的服务端状态）取代时，
        // 绝不能再用它覆盖服务端——否则会把刚生成完成的节点 url/blobKey 冲掉。
        if (canvasStateRef.current !== next) {
          dirtyRef.current = false;
          setSaveState("saved");
          return;
        }
        try {
          const res = await api.saveCanvas({ name, version: versionRef.current, canvas: next });
          if (res.ok) {
            versionRef.current = res.version;
            dirtyRef.current = false;
            setSaveState("saved");
          } else {
            // 版本冲突：以服务端为准重新同步
            dirtyRef.current = false;
            versionRef.current = 0;
            await queryClient.invalidateQueries({ queryKey: ["state"] });
            setSaveState("saved");
          }
        } catch {
          setSaveState("error");
          dirtyRef.current = false;
        }
      }, 600);
    },
    [queryClient],
  );

  const commit = useCallback(
    (next: CanvasData, opts?: { history?: boolean; name?: string }) => {
      if (opts?.history !== false) {
        historyRef.current.past.push(JSON.stringify(canvas));
        if (historyRef.current.past.length > 60) historyRef.current.past.shift();
        historyRef.current.future = [];
        setHistoryTick((t) => t + 1);
      }
      canvasStateRef.current = next;
      setCanvas(next);
      scheduleSave(next, opts?.name ?? projectName);
    },
    [canvas, projectName, scheduleSave],
  );

  const updateNode = useCallback(
    (id: string, patch: Partial<CanvasNode>, history = false) => {
      commit(
        { ...canvas, nodes: canvas.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) },
        { history },
      );
    },
    [canvas, commit],
  );

  const undo = useCallback(() => {
    const prev = historyRef.current.past.pop();
    if (!prev) return;
    historyRef.current.future.push(JSON.stringify(canvas));
    const restored = JSON.parse(prev) as CanvasData;
    setCanvas(restored);
    scheduleSave(restored, projectName);
    setHistoryTick((t) => t + 1);
  }, [canvas, projectName, scheduleSave]);

  const redo = useCallback(() => {
    const next = historyRef.current.future.pop();
    if (!next) return;
    historyRef.current.past.push(JSON.stringify(canvas));
    const restored = JSON.parse(next) as CanvasData;
    setCanvas(restored);
    scheduleSave(restored, projectName);
    setHistoryTick((t) => t + 1);
  }, [canvas, projectName, scheduleSave]);

  const screenToWorld = useCallback(
    (sx: number, sy: number) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const cx = rect ? sx - rect.left : sx;
      const cy = rect ? sy - rect.top : sy;
      return { x: (cx - view.x) / view.scale, y: (cy - view.y) / view.scale };
    },
    [view],
  );

  const centerWorld = useCallback(() => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 200, y: 160 };
    return screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }, [screenToWorld]);

  // 右键菜单与双击菜单共用的打开逻辑：同时记录屏幕坐标（菜单定位）与换算后的画布坐标（节点落点）
  const openCreateMenu = useCallback(
    (clientX: number, clientY: number) => {
      const w = screenToWorld(clientX, clientY);
      return { sx: clientX, sy: clientY, wx: w.x, wy: w.y };
    },
    [screenToWorld],
  );

  const addNode = useCallback(
    (type: NodeType, at?: { x: number; y: number }, patch?: Partial<CanvasNode>) => {
      const pos = at ?? centerWorld();
      const count = canvas.nodes.filter((n) => n.type === type).length;
      const node: CanvasNode = {
        id: uid("n"),
        type,
        x: Math.round(pos.x - NODE_META[type].w / 2 + (count % 5) * 28),
        y: Math.round(pos.y - 90 + (count % 5) * 28),
        w: NODE_META[type].w,
        title: `${NODE_META[type].label}${count + 1}`,
        text: "",
        prompt: "",
        status: "idle",
        ratio: "landscape",
        camera: "无",
        duration: 10,
        color: "#facc15",
        clips: [],
        ...patch,
      };
      knownIdsRef.current?.add(node.id);
      commit({ ...canvas, nodes: [...canvas.nodes, node] });
      setSelected([node.id]);
      return node;
    },
    [canvas, centerWorld, commit],
  );

  // 从「新建节点」菜单建节点：精确落在菜单打开时的画布坐标（覆盖 addNode 的级联偏移），
  // 建后自动选中并聚焦节点内的编辑框，等于打开它的生成/编辑面板
  const createNodeAtPoint = useCallback(
    (type: NodeType, at: { x: number; y: number }) => {
      const node = addNode(type, at, {
        x: Math.round(at.x - NODE_META[type].w / 2),
        y: Math.round(at.y - 90),
      });
      setTimeout(() => {
        const el = document.querySelector<HTMLTextAreaElement>(`[data-node-id="${node.id}"] textarea`)
          ?? document.querySelector<HTMLInputElement>(`[data-node-id="${node.id}"] input`);
        el?.focus();
      }, 80);
      return node;
    },
    [addNode],
  );


  const addNodesBatch = useCallback(
    (specs: { type: NodeType; at: { x: number; y: number }; patch?: Partial<CanvasNode> }[]) => {
      const nodes: CanvasNode[] = specs.map((spec, i) => {
        const count = canvas.nodes.filter((n) => n.type === spec.type).length + i;
        return {
          id: uid("n"),
          type: spec.type,
          x: Math.round(spec.at.x - NODE_META[spec.type].w / 2),
          y: Math.round(spec.at.y - 90),
          w: NODE_META[spec.type].w,
          title: `${NODE_META[spec.type].label}${count + 1}`,
          text: "",
          prompt: "",
          status: "idle",
          ratio: "landscape",
          camera: "无",
          duration: 10,
          color: "#facc15",
          clips: [],
          ...spec.patch,
        };
      });
      for (const n of nodes) knownIdsRef.current?.add(n.id);
      commit({ ...canvas, nodes: [...canvas.nodes, ...nodes] });
      setSelected(nodes.map((n) => n.id));
      return nodes;
    },
    [canvas, commit],
  );

  const createDownstream = useCallback(
    (fromId: string, type: NodeType, at: { x: number; y: number }, patch?: Partial<CanvasNode>) => {
      const count = canvas.nodes.filter((n) => n.type === type).length;
      const node: CanvasNode = {
        id: uid("n"),
        type,
        x: Math.round(at.x),
        y: Math.round(at.y),
        w: NODE_META[type].w,
        title: patch?.title ?? `${NODE_META[type].label}${count + 1}`,
        text: "",
        prompt: "",
        status: "idle",
        ratio: "landscape",
        camera: "无",
        duration: 10,
        color: "#facc15",
        clips: [],
        ...patch,
      };
      knownIdsRef.current?.add(node.id);
      commit({
        ...canvas,
        nodes: [...canvas.nodes, node],
        edges: [...canvas.edges, { id: uid("e"), from: fromId, to: node.id }],
      });
      setSelected([node.id]);
      setConnectMenu(null);
      setTimeout(() => {
        document.querySelector<HTMLTextAreaElement>(`[data-node-id="${node.id}"] textarea`)?.focus();
      }, 80);
      return node;
    },
    [canvas, commit],
  );

  const extractFrameDownstream = useCallback(
    async (source: CanvasNode, at: { x: number; y: number }) => {
      if (!source.url && !source.blobKey) { showNotice("视频还没有画面可抽帧"); return; }
      try {
        const video = document.createElement("video");
        // 直连地址在生产 WebView 媒体管线里加载不了，抽帧同样走分块通道。
        video.src = source.blobKey
          ? await loadMediaObjectUrl(source.blobKey, source.contentType ?? "video/mp4")
          : (source.url as string);
        video.muted = true;
        video.playsInline = true;
        await new Promise<void>((resolve, reject) => {
          video.onloadeddata = () => resolve();
          video.onerror = () => reject(new Error("视频加载失败"));
        });
        video.currentTime = Math.min(0.5, (video.duration || 1) / 2);
        await new Promise<void>((resolve) => { video.onseeked = () => resolve(); });
        const c = document.createElement("canvas");
        c.width = video.videoWidth || 1280;
        c.height = video.videoHeight || 720;
        const g = c.getContext("2d");
        if (!g) throw new Error("抽帧失败");
        g.drawImage(video, 0, 0, c.width, c.height);
        const res = await api.uploadAsset({
          dataBase64: c.toDataURL("image/png").split(",")[1] ?? "",
          mimeType: "image/png",
          filename: `${source.title}-抽帧.png`,
        });
        if (!res.ok || !res.kind) throw new Error(res.error ?? "抽帧保存失败");
        createDownstream(source.id, "image", at, {
          title: `${source.title} 抽帧`,
          blobKey: res.blobKey,
          url: res.url,
          contentType: res.contentType,
          prompt: source.prompt,
        });
        showNotice("已抽帧生成图片节点并连线");
      } catch (e) {
        showNotice(e instanceof Error ? e.message : "抽帧失败");
      }
    },
    [createDownstream, showNotice],
  );

  const deleteNodes = useCallback(
    (ids: string[]) => {
      commit({
        ...canvas,
        nodes: canvas.nodes.filter((n) => !ids.includes(n.id)),
        edges: canvas.edges.filter((e) => !ids.includes(e.from) && !ids.includes(e.to)),
      });
      setSelected([]);
    },
    [canvas, commit],
  );

  const duplicateNodes = useCallback(
    (ids: string[]) => {
      const copies: CanvasNode[] = [];
      for (const id of ids) {
        const src = canvas.nodes.find((n) => n.id === id);
        if (src) copies.push({ ...src, id: uid("n"), x: src.x + 36, y: src.y + 36, title: `${src.title} 副本`, status: "idle" });
      }
      if (copies.length) {
        commit({ ...canvas, nodes: [...canvas.nodes, ...copies] });
        setSelected(copies.map((c) => c.id));
      }
    },
    [canvas, commit],
  );

  const copySelected = useCallback(() => {
    const nodes = canvas.nodes.filter((n) => selected.includes(n.id));
    if (!nodes.length) return;
    clipboardRef.current = {
      nodes: JSON.parse(JSON.stringify(nodes)) as CanvasNode[],
      edges: canvas.edges.filter((e) => selected.includes(e.from) && selected.includes(e.to)),
    };
    showNotice(`已复制 ${nodes.length} 个节点`);
  }, [canvas, selected, showNotice]);

  const pasteClipboard = useCallback(() => {
    const clip = clipboardRef.current;
    if (!clip?.nodes.length) return;
    const idMap = new Map<string, string>();
    const nodes = clip.nodes.map((n) => {
      const id = uid("n");
      idMap.set(n.id, id);
      knownIdsRef.current?.add(id);
      return { ...n, id, x: n.x + 44, y: n.y + 44, status: "idle" as const };
    });
    const edges = clip.edges
      .map((e) => ({ id: uid("e"), from: idMap.get(e.from) ?? "", to: idMap.get(e.to) ?? "" }))
      .filter((e) => e.from && e.to);
    commit({ ...canvas, nodes: [...canvas.nodes, ...nodes], edges: [...canvas.edges, ...edges] });
    setSelected(nodes.map((n) => n.id));
  }, [canvas, commit]);

  const arrange = useCallback(() => {
    if (!canvas.nodes.length) return;
    const positions = layoutCanvasByEdges(canvas.nodes, canvas.edges);
    const nextNodes = canvas.nodes.map((n) => {
      const p = positions.get(n.id);
      return p ? { ...n, x: p.x, y: p.y } : n;
    });
    commit({ ...canvas, nodes: nextNodes });
    // 整理后 fit view：用估算高度算真实包围盒，缩放/平移到看全画布
    const rect = canvasRef.current?.getBoundingClientRect();
    if (rect) {
      const minX = Math.min(...nextNodes.map((n) => n.x)) - 28;
      const minY = Math.min(...nextNodes.map((n) => n.y));
      const maxX = Math.max(...nextNodes.map((n) => n.x + n.w)) + 28;
      const maxY = Math.max(...nextNodes.map((n) => n.y + estimateNodeHeight(n)));
      const scale = Math.max(0.02, Math.min(1, (rect.width - 96) / Math.max(1, maxX - minX), (rect.height - 96) / Math.max(1, maxY - minY)));
      setView({
        scale,
        x: (rect.width - (maxX - minX) * scale) / 2 - minX * scale,
        y: Math.max(12, (rect.height - (maxY - minY) * scale) / 2 - minY * scale),
      });
    }
    showNotice("已按连线关系从左到右整理（Ctrl+Z 可撤销）");
  }, [canvas, commit, showNotice]);

  const locateNode = useCallback(
    (node: CanvasNode) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      setView((v) => ({
        ...v,
        x: rect.width / 2 - (node.x + node.w / 2) * v.scale,
        y: rect.height / 2 - (node.y + 140) * v.scale,
      }));
      setSelected([node.id]);
      setPanel(null);
    },
    [],
  );

  // ---- 上传 ----
  const uploadFiles = useCallback(
    async (files: FileList | File[], at?: { x: number; y: number }, replaceNodeId?: string) => {
      const list = Array.from(files);
      const specs: { type: NodeType; at: { x: number; y: number }; patch?: Partial<CanvasNode> }[] = [];
      let offset = 0;
      for (const file of list) {
        if (file.size > 18 * 1024 * 1024) {
          showNotice(`「${file.name}」超过 18MB，已跳过`);
          continue;
        }
        try {
          const dataBase64 = await fileToBase64(file);
          const res = await api.uploadAsset({ dataBase64, mimeType: file.type, filename: file.name });
          if (!res.ok || !res.kind) {
            showNotice(res.error ?? "上传失败");
            continue;
          }
          if (replaceNodeId) {
            const target = canvas.nodes.find((n) => n.id === replaceNodeId);
            if (target && target.type !== res.kind) {
              showNotice(`该节点是${NODE_META[target.type].label}节点，请上传${NODE_META[target.type].label}文件`);
              continue;
            }
            updateNode(replaceNodeId, {
              blobKey: res.blobKey, url: res.url, contentType: res.contentType,
              status: "idle", error: undefined,
            });
            showNotice("已替换该节点的素材");
            return;
          }
          const pos = at ?? centerWorld();
          specs.push({
            type: res.kind,
            at: { x: pos.x + offset, y: pos.y + offset },
            patch: {
              title: file.name.replace(/\.[^.]+$/, "").slice(0, 40) || NODE_META[res.kind].label,
              blobKey: res.blobKey,
              url: res.url,
              contentType: res.contentType,
            },
          });
          offset += 40;
        } catch (e) {
          showNotice(e instanceof Error ? e.message : "上传失败");
        }
      }
      if (specs.length) {
        addNodesBatch(specs);
        if (specs.length > 1) showNotice(`已上传 ${specs.length} 个素材节点`);
      }
    },
    [addNodesBatch, canvas.nodes, centerWorld, showNotice, updateNode],
  );

  // 生成面板「+ 添加参考图」：上传图片 → 在目标节点左侧生成图片节点并连线进来，
  // 只作参考图传入，不自动设为首帧（首帧只能由用户在面板下拉里手动选）。
  const addReferenceFromFile = useCallback(
    async (file: File, target: CanvasNode) => {
      if (file.size > 18 * 1024 * 1024) {
        showNotice(`「${file.name}」超过 18MB，已跳过`);
        return;
      }
      try {
        const dataBase64 = await fileToBase64(file);
        const res = await api.uploadAsset({ dataBase64, mimeType: file.type, filename: file.name });
        if (!res.ok || !res.kind) {
          showNotice(res.error ?? "参考图上传失败");
          return;
        }
        if (res.kind !== "image") {
          showNotice("参考素材请选择图片文件");
          return;
        }
        const node: CanvasNode = {
          id: uid("n"),
          type: "image",
          x: Math.round(target.x - NODE_META.image.w - 80),
          y: Math.round(target.y),
          w: NODE_META.image.w,
          title: file.name.replace(/\.[^.]+$/, "").slice(0, 40) || "参考图",
          text: "",
          prompt: "",
          status: "idle",
          ratio: "landscape",
          camera: "无",
          duration: 10,
          color: "#facc15",
          clips: [],
          blobKey: res.blobKey,
          url: res.url,
          contentType: res.contentType,
        };
        knownIdsRef.current?.add(node.id);
        commit({
          ...canvas,
          nodes: [...canvas.nodes, node],
          edges: [...canvas.edges, { id: uid("e"), from: node.id, to: target.id }],
        });
        showNotice("参考图已添加并连线到该节点（只作参考图，不会自动设为首帧）");
      } catch (e) {
        showNotice(e instanceof Error ? e.message : "参考图上传失败");
      }
    },
    [canvas, commit, showNotice, updateNode],
  );

  // 立即把指定画布状态保存到服务端（等待防抖保存来不及时用，如关键帧节点要先落库才能被生成接口引用）
  const flushSave = useCallback(
    async (next: CanvasData) => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      const res = await api.saveCanvas({ name: projectName, version: versionRef.current, canvas: next });
      if (res.ok) {
        versionRef.current = res.version;
        dirtyRef.current = false;
        setSaveState("saved");
      } else {
        versionRef.current = 0;
        dirtyRef.current = false;
        await queryClient.invalidateQueries({ queryKey: ["state"] });
        throw new Error("画布刚被更新，本次生成已取消，请重试");
      }
    },
    [projectName, queryClient],
  );

  // 参考行移除素材时同步清掉提示词里的 @ 标签（@ 只能引用已连线节点，不再有选中自动连线）
  const removeRefFromNode = useCallback(
    (targetId: string, refNodeId: string, label: string) => {
      const nextEdges = canvas.edges.filter((e) => !(e.from === refNodeId && e.to === targetId));
      const nodes = canvas.nodes.map((n) => {
        if (n.id !== targetId) return n;
        const prompt = (n.prompt ?? "").replace(new RegExp(`@${label}\\s?`, "g"), "").replace(/\s{2,}/g, " ").trim();
        return {
          ...n,
          prompt,
          refFirst: n.refFirst === refNodeId ? undefined : n.refFirst,
          refLast: n.refLast === refNodeId ? undefined : n.refLast,
        };
      });
      commit({ ...canvas, nodes, edges: nextEdges });
      showNotice(`已移除参考并同步清掉提示词里的 @${label}`);
    },
    [canvas, commit, showNotice],
  );

  // 抽取视频关键帧并落成图片节点（供 @视频 引用作参考图）：返回新节点与更新后的画布
  const extractKeyframeForMention = useCallback(
    async (videoNode: CanvasNode, target: CanvasNode, base: CanvasData, yOffset: number) => {
      if (!videoNode.url && !videoNode.blobKey) throw new Error(`《${videoNode.title}》还没有视频可抽帧`);
      const video = document.createElement("video");
      // 同抽帧：走分块通道取本地 object URL，不用直连地址。
      video.src = videoNode.blobKey
        ? await loadMediaObjectUrl(videoNode.blobKey, videoNode.contentType ?? "video/mp4")
        : (videoNode.url as string);
      video.muted = true;
      video.playsInline = true;
      await new Promise<void>((resolve, reject) => {
        video.onloadeddata = () => resolve();
        video.onerror = () => reject(new Error(`《${videoNode.title}》加载失败，无法抽关键帧`));
      });
      video.currentTime = Math.min(0.6, (video.duration || 1) / 2);
      await new Promise<void>((resolve) => { video.onseeked = () => resolve(); });
      const scale = Math.min(1, 1280 / Math.max(video.videoWidth || 1280, 1));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round((video.videoWidth || 1280) * scale));
      c.height = Math.max(1, Math.round((video.videoHeight || 720) * scale));
      const g = c.getContext("2d");
      if (!g) throw new Error("关键帧抽取失败");
      g.drawImage(video, 0, 0, c.width, c.height);
      const res = await api.uploadAsset({
        dataBase64: c.toDataURL("image/jpeg", 0.85).split(",")[1] ?? "",
        mimeType: "image/jpeg",
        filename: `${videoNode.title}-关键帧.jpg`,
      });
      if (!res.ok || !res.kind) throw new Error(res.error ?? "关键帧保存失败");
      const imgNode: CanvasNode = {
        id: uid("n"),
        type: "image",
        x: Math.round(target.x - NODE_META.image.w - 90),
        y: Math.round(target.y + yOffset),
        w: NODE_META.image.w,
        title: `${videoNode.title} 关键帧`.slice(0, 40),
        text: "",
        prompt: "",
        status: "idle",
        ratio: "landscape",
        camera: "无",
        duration: 10,
        color: "#facc15",
        clips: [],
        blobKey: res.blobKey,
        url: res.url,
        contentType: res.contentType,
      };
      knownIdsRef.current?.add(imgNode.id);
      const next: CanvasData = {
        ...base,
        nodes: [...base.nodes, imgNode],
        edges: [...base.edges, { id: uid("e"), from: imgNode.id, to: target.id }],
      };
      return { imgNode, next };
    },
    [],
  );

  // ---- 生成动作 ----
  const generateImage = useMutation({
    mutationFn: async (node: CanvasNode) => {
      const prompt = (node.prompt ?? "").trim();
      if (!prompt) throw new Error("先在节点里写生图提示词");
      // @ 引用映射：被 @ 到的图片按编号作参考图（服务端视觉分析后并入提示词）；
      // @视频 先抽关键帧落成图片节点再作参考图；@文本 内容拼入；@音频 仅文字说明。
      const seq = buildMentionRefs(node, canvas.nodes, canvas.edges);
      const byLabel = new Map(seq.map((r) => [r.label, r]));
      const tokens = parseMentionTokens(prompt);
      const valid = tokens.filter((t) => byLabel.has(t.label));
      const stale = tokens.filter((t) => !byLabel.has(t.label));
      if (stale.length) showNotice(`提示词里的 ${stale.map((t) => `@${t.label}`).join("、")} 已失效（素材未连入），本次生成将忽略`);
      let working = canvas;
      const keyframeByVideoId = new Map<string, CanvasNode>();
      for (const t of valid.filter((x) => x.kind === "video")) {
        const ref = byLabel.get(t.label);
        if (!ref || keyframeByVideoId.has(ref.node.id)) continue;
        const made = await extractKeyframeForMention(ref.node, node, working, keyframeByVideoId.size * 300);
        keyframeByVideoId.set(ref.node.id, made.imgNode);
        working = made.next;
      }
      const hasKeyframes = working !== canvas;
      if (hasKeyframes) {
        // 状态更新并入同一份画布一起提交，避免用旧闭包画布覆盖刚建的关键帧节点
        working = { ...working, nodes: working.nodes.map((n) => (n.id === node.id ? { ...n, status: "generating" as const, error: undefined } : n)) };
        commit(working, { history: false });
        await flushSave(working);
      }
      const refImages: { nodeId: string; title: string; label: string; dataBase64: string }[] = [];
      const appendix: string[] = [];
      const seenImg = new Set<string>();
      for (const t of valid) {
        const ref = byLabel.get(t.label);
        if (!ref) continue;
        if (ref.kind === "image" && !seenImg.has(ref.node.id)) {
          seenImg.add(ref.node.id);
          refImages.push({ nodeId: ref.node.id, title: ref.node.title, label: ref.label, dataBase64: (await refPayloadForNode(ref.node)).dataBase64 });
        } else if (ref.kind === "video") {
          const kf = keyframeByVideoId.get(ref.node.id);
          if (kf && !seenImg.has(kf.id)) {
            seenImg.add(kf.id);
            refImages.push({ nodeId: kf.id, title: kf.title, label: t.label, dataBase64: (await refPayloadForNode(kf)).dataBase64 });
            appendix.push(`@${t.label}《${ref.node.title}》以关键帧图《${kf.title}》作参考（动作模仿为提示词约束）`);
          }
        } else if (ref.kind === "text") {
          appendix.push(`参考文本 @${t.label}《${ref.node.title}》：${(ref.node.text || ref.node.prompt || "").slice(0, 500)}`);
        } else if (ref.kind === "audio") {
          appendix.push(`@音频${t.index}《${ref.node.title}》仅作文字说明参考${ref.node.text ? `：${ref.node.text.slice(0, 200)}` : "（无文字说明）"}；不支持音频输入`);
        }
      }
      if (!hasKeyframes) updateNode(node.id, { status: "generating", error: undefined });
      const fullPrompt = [prompt, ...appendix].filter(Boolean).join("\n") + cameraPromptSuffix(node);
      const res = await api.generateImage({
        nodeId: node.id,
        prompt: fullPrompt.slice(0, 4000),
        promptDisplay: prompt,
        orientation: node.ratio ?? "landscape",
        refImages: refImages.slice(0, 4),
      });
      if (!res.ok) throw new Error(res.error ?? "生图失败");
      return res;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["state"] }),
    onError: (e) => {
      showNotice(e instanceof Error ? e.message : "生图失败");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  const requestVideo = useMutation({
    mutationFn: async (node: CanvasNode) => {
      const prompt = (node.prompt ?? "").trim();
      if (!prompt) throw new Error("先在节点里写视频提示词");
      // @ 引用映射：提示词里出现 @ 标签时，参考图严格按引用序列编号传入，
      // 并在发给模型的提示词里写明「参考图K = @标签《标题》」对应关系；
      // @视频 先抽关键帧落成图片节点作参考图；@音频 仅文字说明；@文本 内容拼入。
      const seq = buildMentionRefs(node, canvas.nodes, canvas.edges);
      const byLabel = new Map(seq.map((r) => [r.label, r]));
      const tokens = parseMentionTokens(prompt);
      const valid = tokens.filter((t) => byLabel.has(t.label));
      const stale = tokens.filter((t) => !byLabel.has(t.label));
      if (stale.length) showNotice(`提示词里的 ${stale.map((t) => `@${t.label}`).join("、")} 已失效（素材未连入），本次生成将忽略`);
      const hasMentions = valid.length > 0;

      let working = canvas;
      const keyframeByVideoId = new Map<string, CanvasNode>();
      for (const t of valid.filter((x) => x.kind === "video")) {
        const ref = byLabel.get(t.label);
        if (!ref || keyframeByVideoId.has(ref.node.id)) continue;
        const made = await extractKeyframeForMention(ref.node, node, working, keyframeByVideoId.size * 300);
        keyframeByVideoId.set(ref.node.id, made.imgNode);
        working = made.next;
      }
      const hasKeyframes = working !== canvas;
      if (hasKeyframes) {
        working = { ...working, nodes: working.nodes.map((n) => (n.id === node.id ? { ...n, status: "generating" as const, error: undefined } : n)) };
        commit(working, { history: false });
        await flushSave(working);
      } else {
        updateNode(node.id, { status: "generating", error: undefined });
      }
      const workNodes = working.nodes;
      const workEdges = working.edges;

      const toRef = async (n?: CanvasNode) => {
        if (!n?.url) return undefined;
        return refPayloadForNode(n);
      };

      let firstNode: CanvasNode | undefined;
      let lastNode: CanvasNode | undefined;
      let extraRefNodes: CanvasNode[] = [];
      let finalPrompt = prompt;
      if (hasMentions) {
        // 传入顺序 = 引用序列中的图片顺序，全部只作参考图传入；只有用户在
        // 面板下拉里手动选定的首帧/尾帧才分别占用首帧/尾帧槽位，关键帧随后
        const seqImages = seq.filter((r) => r.kind === "image").map((r) => r.node);
        const labelOfImage = new Map(seq.filter((r) => r.kind === "image").map((r) => [r.node.id, r.label]));
        firstNode = node.refFirst ? seqImages.find((n) => n.id === node.refFirst) : undefined;
        const lastRef = node.refLast ? seqImages.find((n) => n.id === node.refLast) : undefined;
        lastNode = lastRef && lastRef.id !== firstNode?.id ? lastRef : undefined;
        extraRefNodes = seqImages.filter((n) => n.id !== firstNode?.id && n.id !== lastNode?.id);
        const keyframes = [...keyframeByVideoId.values()];
        extraRefNodes = [...extraRefNodes, ...keyframes].slice(0, 4);
        // 对应关系按实际传入顺序编号：手动选定的首帧排第一、尾帧排最后，其余按引用顺序依次编号
        const passList: { n: CanvasNode; note: string }[] = [];
        if (firstNode) passList.push({ n: firstNode, note: `@${labelOfImage.get(firstNode.id) ?? ""}《${firstNode.title}》` });
        for (const n of extraRefNodes) {
          const kfVideo = [...keyframeByVideoId.entries()].find(([, kf]) => kf.id === n.id);
          if (kfVideo) {
            const vRef = seq.find((r) => r.node.id === kfVideo[0]);
            passList.push({ n, note: `@${vRef?.label ?? "视频"}《${vRef?.node.title ?? ""}》的关键帧（动作模仿为提示词约束，原生生成不能直接读取视频文件）` });
          } else {
            passList.push({ n, note: `@${labelOfImage.get(n.id) ?? ""}《${n.title}》` });
          }
        }
        if (lastNode) passList.push({ n: lastNode, note: `@${labelOfImage.get(lastNode.id) ?? ""}《${lastNode.title}》（尾帧）` });
        const lines = passList.map((p, i) => `参考图${i + 1} = ${p.note}`);
        const seenAux = new Set<string>();
        for (const t of valid) {
          if (t.kind !== "text" && t.kind !== "audio") continue;
          if (seenAux.has(t.label)) continue;
          seenAux.add(t.label);
          const ref = byLabel.get(t.label);
          if (!ref) continue;
          if (t.kind === "text") lines.push(`参考文本 @${t.label}《${ref.node.title}》：${(ref.node.text || ref.node.prompt || "").slice(0, 500)}`);
          else lines.push(`@${t.label}《${ref.node.title}》仅作文字说明参考${ref.node.text ? `：${ref.node.text.slice(0, 200)}` : "（该音频节点无文字说明）"}；原生生成不支持音频输入、音色克隆与对口型`);
        }
        if (lines.length) finalPrompt = `${prompt}\n\n【参考对应关系】\n${lines.join("\n")}`;
      } else {
        // 无 @ 时：连线图片全部只作参考图；只有用户在下拉里手动选定的
        // 首帧/尾帧才占用首帧/尾帧槽位，不再把连线第一张图自动当首帧
        const upstreamImages = workEdges
          .filter((e) => e.to === node.id)
          .map((e) => workNodes.find((n) => n.id === e.from))
          .filter((n): n is CanvasNode => Boolean(n && n.type === "image" && n.url));
        firstNode = workNodes.find((n) => n.id === node.refFirst && n.url);
        lastNode = workNodes.find((n) => n.id === node.refLast && n.url);
        extraRefNodes = upstreamImages
          .filter((n) => n.id !== firstNode?.id && n.id !== lastNode?.id)
          .slice(0, 4);
      }
      const refImages = [];
      for (const n of extraRefNodes) {
        const ref = await toRef(n);
        if (ref) refImages.push(ref);
      }
      // 运镜选「无」（默认）时不传任何运镜措辞：camera 传空串，服务端不注入
      // 运镜句；摄像机参数是用户单独开启的明确选择，仍照常拼入。
      const cameraBase = node.camera ?? "无";
      const cameraSuffix = node.cameraOn ? `${node.cameraBody ?? ""} ${node.lens ?? ""} ${node.focal ?? ""} ${node.aperture ?? ""}`.trim() : "";
      const cameraArg = [cameraBase === "无" ? "" : cameraBase, cameraSuffix].filter(Boolean).join("，");
      const res = await api.requestVideo({
        nodeId: node.id,
        prompt: finalPrompt.slice(0, 4000),
        promptDisplay: prompt,
        camera: cameraArg,
        duration: Math.min(30, node.duration ?? 10),
        resolution: node.resolution ?? "1080p",
        refFirst: await toRef(firstNode),
        refLast: await toRef(lastNode),
        refImages,
      });
      if (!res.ok) throw new Error(res.error ?? "视频任务启动失败");
      return res;
    },
    onSuccess: (res) => {
      showNotice(res.genInfo ? `视频生成中：${res.genInfo}` : "视频生成中，完成后会自动出现在节点里（约需几分钟）");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e, node) => {
      updateNode(node.id, { status: "error", error: e instanceof Error ? e.message : "视频生成失败", errorAt: Date.now() });
      showNotice(e instanceof Error ? e.message : "视频生成失败");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  const aiText = useMutation({
    mutationFn: async (args: { node: CanvasNode; mode: "expand" | "storyboard" | "polish" }) => {
      const text = (args.node.text ?? "").trim();
      if (!text) throw new Error("先在文本节点里写点内容");
      const res = await api.aiText({ nodeId: args.node.id, mode: args.mode, text });
      if (!res.ok) throw new Error(res.error ?? "AI 生成失败");
      return res;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["state"] }),
    onError: (e) => showNotice(e instanceof Error ? e.message : "AI 生成失败"),
  });

  const batchGenerate = useMutation({
    mutationFn: async (node: CanvasNode) => {
      const upstream = canvas.edges.filter((e) => e.to === node.id)
        .map((e) => canvas.nodes.find((n) => n.id === e.from))
        .filter((n): n is CanvasNode => Boolean(n));
      const upstreamText = upstream
        .filter((n) => n.type === "text" || n.type === "config")
        .map((n) => n.text || n.prompt || "").filter(Boolean).join("\n");
      const upstreamImagePrompts = upstream
        .filter((n) => n.type === "image" && n.prompt)
        .map((n) => n.prompt ?? "").join("\n");
      const prompt = [upstreamText, upstreamImagePrompts, (node.prompt ?? "").trim()].filter(Boolean).join("\n").trim();
      if (!prompt && !upstream.some((n) => n.type === "image" && n.url)) {
        throw new Error("先在配置节点写提示词，或连线一个有内容的文本/图片节点");
      }
      const upstreamImages = [];
      for (const img of upstream.filter((n) => n.type === "image" && n.url).slice(0, 3)) {
        upstreamImages.push(await refPayloadForNode(img));
      }
      const res = await api.batchGenerate({
        nodeId: node.id,
        prompt: (prompt || "基于上游参考图生成同风格画面") + cameraPromptSuffix(node),
        mode: node.genMode === "text" ? "text" : "image",
        count: Math.min(4, node.count ?? 2),
        orientation: node.ratio ?? "landscape",
        upstreamImages,
      });
      if (!res.ok) throw new Error(res.error ?? "批量生成失败");
      return res;
    },
    onSuccess: (res) => { showNotice(res.genInfo ?? `已生成 ${res.created} 个结果节点`); queryClient.invalidateQueries({ queryKey: ["state"] }); },
    onError: (e) => showNotice(e instanceof Error ? e.message : "批量生成失败"),
  });

  // ---- 多视频合成 / 多图参考 ----
  const mergeVideos = useMutation({
    mutationFn: async (args: { nodes: CanvasNode[]; targetNodeId?: string }) => {
      const clips = [];
      let totalBytes = 0;
      for (const node of args.nodes) {
        if (!node.url) throw new Error(`《${node.title}》还没有成片，不能合成`);
        const resp = await fetch(node.url);
        if (!resp.ok) throw new Error(`读取《${node.title}》失败`);
        const blob = await resp.blob();
        totalBytes += blob.size;
        if (totalBytes > 64 * 1024 * 1024) {
          throw new Error("所选视频总大小超过 64MB，请减少片段或先下载后用剪辑软件合成");
        }
        const dataBase64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? "").split(",")[1] ?? "");
          reader.onerror = () => reject(new Error("视频读取失败"));
          reader.readAsDataURL(blob);
        });
        clips.push({ nodeId: node.id, title: node.title, dataBase64 });
      }
      const maxX = Math.max(...args.nodes.map((n) => n.x + n.w));
      const minY = Math.min(...args.nodes.map((n) => n.y));
      const res = await api.mergeVideos({
        clips,
        at: { x: maxX + 120, y: minY },
        targetNodeId: args.targetNodeId,
      });
      if (!res.ok) throw new Error(res.error ?? "视频合成失败");
      return res;
    },
    onSuccess: (res) => {
      setMergePanel(null);
      showNotice(`合成完成：一条约 ${res.durationSec ?? "?"} 秒的视频已落到画布新节点，可直接播放/下载`);
      if (res.nodeId) setSelected([res.nodeId]);
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e) => {
      showNotice(e instanceof Error ? `合成失败：${e.message}` : "合成失败");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  const selectedVideoClips = canvas.nodes
    .filter((n) => selected.includes(n.id) && n.type === "video" && n.url && n.blobKey)
    .sort((a, b) => a.x - b.x || a.y - b.y);
  const selectedImages = canvas.nodes
    .filter((n) => selected.includes(n.id) && n.type === "image" && n.url)
    .sort((a, b) => a.x - b.x || a.y - b.y);

  const createMultiRefNode = (kind: "image" | "video") => {
    const imgs = selectedImages;
    if (imgs.length < 2) return;
    setRefMenuOpen(false);
    const maxX = Math.max(...imgs.map((n) => n.x + n.w));
    const minY = Math.min(...imgs.map((n) => n.y));
    const node: CanvasNode = {
      id: uid("n"),
      type: kind === "image" ? "config" : "video",
      x: Math.round(maxX + 140),
      y: Math.round(minY),
      w: 340,
      title: kind === "image" ? `多图参考生图（${imgs.length} 张）` : `多图参考生视频（${imgs.length} 张）`,
      text: "",
      prompt: kind === "image"
        ? `参考所选 ${imgs.length} 张图片的主体与风格，生成新画面：`
        : `参考所选 ${imgs.length} 张图片的主体与场景，生成一段视频：`,
      status: "idle",
      ratio: "landscape",
      camera: "无",
      duration: 10,
      color: "#facc15",
      clips: [],
      genMode: "image",
      count: 2,
    };
    knownIdsRef.current?.add(node.id);
    commit({
      ...canvas,
      nodes: [...canvas.nodes, node],
      edges: [...canvas.edges, ...imgs.map((n) => ({ id: uid("e"), from: n.id, to: node.id }))],
    });
    setSelected([node.id]);
    showNotice(kind === "image"
      ? `已建生成配置并连入 ${imgs.length} 张参考图，补充提示词后点「批量生成」（会先视觉分析参考图）`
      : `已建视频节点并连入 ${imgs.length} 张参考图（全部作参考图，不自动设首帧），填提示词后点生成`);
  };

  // ---- 画布手势 ----
  const gestureRef = useRef<{
    kind: "pan" | "drag-node" | "connect" | "pinch" | "box" | "resize";
    startX: number; startY: number;
    viewX: number; viewY: number;
    nodeIds: string[];
    nodeStarts: Map<string, { x: number; y: number }>;
    fromId?: string;
    pinchDist?: number;
    pinchScale?: number;
    baseSelected?: string[];
    nodeHeights?: Map<string, number>;
  } | null>(null);
  const [connectLine, setConnectLine] = useState<{ fromId: string; x: number; y: number } | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());

  const startPanGesture = (clientX: number, clientY: number) => {
    gestureRef.current = {
      kind: "pan", startX: clientX, startY: clientY,
      viewX: view.x, viewY: view.y, nodeIds: [], nodeStarts: new Map(),
    };
    setPanning(true);
  };

  // 中键平移：在画布任意位置（空白或节点上）按住鼠标中键拖动都平移画布。
  // 用捕获阶段抢在节点/端口/连线/工具条自身的 pointerdown 之前处理：
  // preventDefault 阻止浏览器中键默认行为（自动滚动圆圈、链接新标签页等），
  // stopPropagation 让中键不触发选中、拖节点、连线、播放等其它动作。
  const onMiddlePanPointerDownCapture = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse" || e.button !== 1) return;
    e.preventDefault();
    e.stopPropagation();
    setContextMenu(null);
    setCreateMenu(null);
    setConnectMenu(null);
    setSelectedEdge(null);
    setMoreOpen(null);
    startPanGesture(e.clientX, e.clientY);
  };

  const onCanvasPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("[data-node-id], [data-ui]")) return;
    setContextMenu(null);
    setCreateMenu(null);
    setConnectMenu(null);
    setSelectedEdge(null);
    setMoreOpen(null);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      const pts = Array.from(pointersRef.current.values());
      const a = pts[0]; const b = pts[1];
      if (a && b) {
        gestureRef.current = {
          kind: "pinch", startX: e.clientX, startY: e.clientY,
          viewX: view.x, viewY: view.y, nodeIds: [], nodeStarts: new Map(),
          pinchDist: Math.hypot(a.x - b.x, a.y - b.y), pinchScale: view.scale,
        };
      }
      return;
    }
    // 手势分工（对标 LibTV/TapNow）：选择模式左键拖空白 = 框选多选；
    // 抓手模式 / 空格+拖动 / 中键 = 平移画布；Ctrl/⌘+拖动任意模式都框选；
    // Shift+框选 = 在已有选择上追加。
    const wantBox = e.button === 0 && !spaceHeld && (toolMode === "select" || e.ctrlKey || e.metaKey);
    if (wantBox) {
      const w = screenToWorld(e.clientX, e.clientY);
      const heights = new Map<string, number>();
      document.querySelectorAll<HTMLElement>("[data-node-id]").forEach((el) => {
        const id = el.getAttribute("data-node-id");
        if (id) heights.set(id, el.offsetHeight);
      });
      gestureRef.current = {
        kind: "box", startX: w.x, startY: w.y,
        viewX: view.x, viewY: view.y, nodeIds: [], nodeStarts: new Map(),
        baseSelected: e.shiftKey ? [...selected] : [],
        nodeHeights: heights,
      };
      setBoxSelect({ x1: w.x, y1: w.y, x2: w.x, y2: w.y });
      return;
    }
    if (e.button === 0 || e.button === 1) {
      if (e.button === 1) e.preventDefault();
      startPanGesture(e.clientX, e.clientY);
    }
  };

  const boxHitIds = useCallback((g: NonNullable<typeof gestureRef.current>, wx: number, wy: number) => {
    const minX = Math.min(g.startX, wx); const maxX = Math.max(g.startX, wx);
    const minY = Math.min(g.startY, wy); const maxY = Math.max(g.startY, wy);
    return canvas.nodes
      .filter((n) => {
        const h = g.nodeHeights?.get(n.id) ?? 300;
        return n.x + n.w > minX && n.x < maxX && n.y + h > minY && n.y < maxY;
      })
      .map((n) => n.id);
  }, [canvas.nodes]);

  const onNodePointerDown = (e: React.PointerEvent, node: CanvasNode) => {
    if (e.button !== 0) return; // 中键走画布平移（捕获处理），不选中/不拖节点
    if ((e.target as HTMLElement).closest("button, textarea, input, select, video, audio, a, [data-port]")) return;
    e.stopPropagation();
    let ids = e.shiftKey || e.ctrlKey || e.metaKey
      ? selected.includes(node.id) ? selected.filter((s) => s !== node.id) : [...selected, node.id]
      : selected.includes(node.id) ? selected : [node.id];
    if (node.type === "group" && node.sceneJson) {
      try {
        const members = JSON.parse(node.sceneJson) as string[];
        ids = Array.from(new Set([node.id, ...members.filter((id) => canvas.nodes.some((n) => n.id === id))]));
      } catch { /* 忽略损坏的分组数据 */ }
    }
    setSelected(ids);
    historyRef.current.past.push(JSON.stringify(canvas));
    historyRef.current.future = [];
    const starts = new Map<string, { x: number; y: number }>();
    for (const id of ids) {
      const n = canvas.nodes.find((x) => x.id === id);
      if (n) starts.set(id, { x: n.x, y: n.y });
    }
    gestureRef.current = {
      kind: "drag-node", startX: e.clientX, startY: e.clientY,
      viewX: view.x, viewY: view.y, nodeIds: ids, nodeStarts: starts,
    };
  };

  const onResizePointerDown = (e: React.PointerEvent, node: CanvasNode) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    historyRef.current.past.push(JSON.stringify(canvas));
    historyRef.current.future = [];
    gestureRef.current = {
      kind: "resize", startX: e.clientX, startY: e.clientY,
      viewX: node.w, viewY: 0, nodeIds: [node.id], nodeStarts: new Map(),
    };
  };

  const onPortPointerDown = (e: React.PointerEvent, node: CanvasNode) => {
    if (e.button !== 0) return; // 中键不连线，走画布平移
    e.stopPropagation();
    const w = screenToWorld(e.clientX, e.clientY);
    gestureRef.current = {
      kind: "connect", startX: e.clientX, startY: e.clientY,
      viewX: view.x, viewY: view.y, nodeIds: [], nodeStarts: new Map(), fromId: node.id,
    };
    setConnectLine({ fromId: node.id, x: w.x, y: w.y });
  };

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (pointersRef.current.has(e.pointerId)) {
        pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      const g = gestureRef.current;
      if (!g) return;
      if (g.kind === "pan") {
        setView((v) => ({ ...v, x: g.viewX + (e.clientX - g.startX), y: g.viewY + (e.clientY - g.startY) }));
      } else if (g.kind === "pinch" && pointersRef.current.size >= 2) {
        const pts = Array.from(pointersRef.current.values());
        const a = pts[0]; const b = pts[1];
        if (a && b && g.pinchDist && g.pinchScale) {
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          const scale = Math.min(2.5, Math.max(0.2, (g.pinchScale * dist) / g.pinchDist));
          setView((v) => ({ ...v, scale }));
        }
      } else if (g.kind === "drag-node") {
        let dx = (e.clientX - g.startX) / view.scale;
        let dy = (e.clientY - g.startY) / view.scale;
        // 对齐吸附：与其它节点左/中/右、上/中线接近时吸附并显示辅助线
        const firstId = g.nodeIds[0];
        const firstStart = firstId ? g.nodeStarts.get(firstId) : undefined;
        const firstNode = firstId ? canvas.nodes.find((n) => n.id === firstId) : undefined;
        const guide: { x?: number; y?: number } = {};
        if (firstStart && firstNode) {
          const candX = [firstStart.x + dx, firstStart.x + dx + firstNode.w / 2, firstStart.x + dx + firstNode.w];
          const candY = [firstStart.y + dy, firstStart.y + dy + 60];
          for (const other of canvas.nodes) {
            if (g.nodeIds.includes(other.id)) continue;
            for (const ox of [other.x, other.x + other.w / 2, other.x + other.w]) {
              const hit = candX.findIndex((cx) => Math.abs(cx - ox) < 8);
              if (hit >= 0) { dx += ox - (candX[hit] ?? ox); guide.x = ox; }
            }
            for (const oy of [other.y, other.y + 60]) {
              const hit = candY.findIndex((cy) => Math.abs(cy - oy) < 8);
              if (hit >= 0) { dy += oy - (candY[hit] ?? oy); guide.y = oy; }
            }
          }
        }
        setSnapGuide(guide);
        const fdx = dx; const fdy = dy;
        setCanvas((c) => ({
          ...c,
          nodes: c.nodes.map((n) => {
            const start = g.nodeStarts.get(n.id);
            return start ? { ...n, x: Math.round(start.x + fdx), y: Math.round(start.y + fdy) } : n;
          }),
        }));
        dirtyRef.current = true;
      } else if (g.kind === "box") {
        const w = screenToWorld(e.clientX, e.clientY);
        setBoxSelect({ x1: g.startX, y1: g.startY, x2: w.x, y2: w.y });
        // 拖动中实时高亮框中节点（Shift 追加时保留原有选择）
        setSelected(Array.from(new Set([...(g.baseSelected ?? []), ...boxHitIds(g, w.x, w.y)])));
      } else if (g.kind === "resize") {
        const dw = (e.clientX - g.startX) / view.scale;
        const targetId = g.nodeIds[0];
        setCanvas((c) => ({
          ...c,
          nodes: c.nodes.map((n) => (n.id === targetId ? { ...n, w: Math.round(Math.min(900, Math.max(180, g.viewX + dw))) } : n)),
        }));
        dirtyRef.current = true;
      } else if (g.kind === "connect" && g.fromId) {
        const w = screenToWorld(e.clientX, e.clientY);
        setConnectLine({ fromId: g.fromId, x: w.x, y: w.y });
      }
    };
    const up = (e: PointerEvent) => {
      pointersRef.current.delete(e.pointerId);
      const g = gestureRef.current;
      gestureRef.current = null;
      setPanning(false);
      if (!g) return;
      setSnapGuide({});
      if (g.kind === "drag-node" || g.kind === "resize") {
        setCanvas((c) => {
          scheduleSave(c, projectName);
          return c;
        });
      } else if (g.kind === "box") {
        const w = screenToWorld(e.clientX, e.clientY);
        const dragged = Math.abs(w.x - g.startX) > 4 / view.scale || Math.abs(w.y - g.startY) > 4 / view.scale;
        if (dragged) {
          setSelected(Array.from(new Set([...(g.baseSelected ?? []), ...boxHitIds(g, w.x, w.y)])));
        } else if (!(g.baseSelected && g.baseSelected.length)) {
          // 点空白（没拖动）取消选择
          setSelected([]);
        }
        setBoxSelect(null);
      } else if (g.kind === "connect" && g.fromId) {
        setConnectLine(null);
        const el = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-node-id]");
        const toId = el?.getAttribute("data-node-id");
        if (toId && toId !== g.fromId) {
          setCanvas((c) => {
            if (c.edges.some((edge) => edge.from === g.fromId && edge.to === toId)) return c;
            const next = { ...c, edges: [...c.edges, { id: uid("e"), from: g.fromId as string, to: toId }] };
            historyRef.current.past.push(JSON.stringify(c));
            scheduleSave(next, projectName);
            return next;
          });
          showNotice("已连线：上一步产出将作为下一步参考");
        } else if (!toId || toId === g.fromId) {
          const w = screenToWorld(e.clientX, e.clientY);
          setConnectMenu({ fromId: g.fromId, sx: e.clientX, sy: e.clientY, wx: w.x, wy: w.y });
        }
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [view.scale, screenToWorld, scheduleSave, projectName, showNotice, canvas, boxHitIds]);

  const onWheel = (e: React.WheelEvent) => {
    if ((e.target as HTMLElement).closest("[data-ui], textarea")) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    setView((v) => {
      const scale = Math.min(2.5, Math.max(0.2, v.scale * (e.deltaY < 0 ? 1.1 : 0.9)));
      const wx = (cx - v.x) / v.scale;
      const wy = (cy - v.y) / v.scale;
      return { scale, x: cx - wx * scale, y: cy - wy * scale };
    });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = target.closest("textarea, input, select, [contenteditable]");
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "z") {
        if (typing) return;
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      } else if (mod && e.key.toLowerCase() === "y" && !typing) {
        e.preventDefault(); redo();
      } else if (mod && e.key.toLowerCase() === "a" && !typing) {
        e.preventDefault(); setSelected(canvas.nodes.map((n) => n.id));
      } else if (mod && e.key.toLowerCase() === "c" && !typing && selected.length) {
        copySelected();
      } else if (mod && e.key.toLowerCase() === "v" && !typing && clipboardRef.current) {
        e.preventDefault(); pasteClipboard();
      } else if (e.key === " " && !typing && !target.closest("button")) {
        e.preventDefault();
        setSpaceHeld(true);
      } else if (!typing && !mod && e.key.toLowerCase() === "v") {
        setToolMode("select");
      } else if (!typing && !mod && e.key.toLowerCase() === "h") {
        setToolMode("hand");
      } else if (e.key === "Escape") {
        setSelected([]); setPanel(null); setContextMenu(null); setCreateMenu(null); setConnectMenu(null); setSelectedEdge(null); setMoreOpen(null); setMergePanel(null); setRefMenuOpen(false);
      } else if ((e.key === "Delete" || e.key === "Backspace") && !typing && selectedEdge) {
        commit({ ...canvas, edges: canvas.edges.filter((edge) => edge.id !== selectedEdge) });
        setSelectedEdge(null);
        showNotice("连线已删除");
      } else if ((e.key === "Delete" || e.key === "Backspace") && !typing && selected.length) {
        deleteNodes(selected);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [undo, redo, deleteNodes, selected, canvas, copySelected, pasteClipboard, selectedEdge, commit, showNotice]);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest("textarea, input, select, [contenteditable]")) return;
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length) { void uploadFiles(files); return; }
      const text = e.clipboardData?.getData("text/plain")?.trim();
      if (text && !clipboardRef.current) addNode("text", undefined, { text, title: text.slice(0, 24) });
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [uploadFiles, addNode]);

  // 浮层统一行为：同一时间只开一个；点浮层外任意处全部关闭（Esc 由键盘处理统一关）。
  // 浮层本体标记 data-popover、开关按钮标记 data-popover-toggle，这两处点击不触发关闭。
  const closeAllPopovers = useCallback(() => {
    setPanel(null);
    setMoreOpen(null);
    setContextMenu(null);
    setCreateMenu(null);
    setConnectMenu(null);
    setMergePanel(null);
    setRefMenuOpen(false);
  }, []);

  const togglePanel = useCallback(
    (p: Exclude<Panel, null>) => {
      setMoreOpen(null);
      setContextMenu(null);
      setCreateMenu(null);
      setConnectMenu(null);
      setMergePanel(null);
      setRefMenuOpen(false);
      setPanel((cur) => (cur === p ? null : p));
    },
    [],
  );

  useEffect(() => {
    const onDocPointerDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("[data-popover], [data-popover-toggle]")) return;
      closeAllPopovers();
    };
    document.addEventListener("pointerdown", onDocPointerDown, true);
    return () => document.removeEventListener("pointerdown", onDocPointerDown, true);
  }, [closeAllPopovers]);

  const relatedIds = useMemo(() => {
    if (!selected.length) return null;
    const set = new Set<string>(selected);
    for (const e of canvas.edges) {
      if (selected.includes(e.from)) set.add(e.to);
      if (selected.includes(e.to)) set.add(e.from);
    }
    return set;
  }, [selected, canvas.edges]);

  const nodeById = useMemo(() => new Map(canvas.nodes.map((n) => [n.id, n])), [canvas.nodes]);
  const mediaNodes = canvas.nodes.filter((n) => n.url && (n.type === "image" || n.type === "video" || n.type === "audio"));
  const usageTotal = server?.usage.total ?? 0;

  const edgePath = (edge: CanvasEdge) => {
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (!from || !to) return null;
    const x1 = from.x + from.w;
    const y1 = from.y + 60;
    const x2 = to.x;
    const y2 = to.y + 60;
    const bend = Math.max(50, Math.abs(x2 - x1) / 2);
    return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
  };

  const groupSelected = () => {
    const sel = canvas.nodes.filter((n) => selected.includes(n.id) && n.type !== "group");
    if (sel.length < 2) {
      showNotice("先拖空白框选（或 Shift 点击）至少 2 个节点，再点分组");
      return;
    }
    const minX = Math.min(...sel.map((n) => n.x)) - 24;
    const minY = Math.min(...sel.map((n) => n.y)) - 44;
    const maxX = Math.max(...sel.map((n) => n.x + n.w)) + 24;
    const group: CanvasNode = { id: uid("n"), type: "group", x: minX, y: minY, w: Math.min(900, maxX - minX), title: `分组 ${canvas.nodes.filter((n) => n.type === "group").length + 1}`, status: "idle", sceneJson: JSON.stringify(sel.map((n) => n.id)) };
    knownIdsRef.current?.add(group.id);
    commit({ ...canvas, nodes: [group, ...canvas.nodes] });
    showNotice("已分组，拖动分组框可整体移动组内节点");
  };

  const railItems: { label: string; icon: typeof Type; action: () => void }[] = [
    { label: "图片", icon: ImageIcon, action: () => addNode("image") },
    { label: "文本", icon: Type, action: () => addNode("text") },
    { label: "生成配置", icon: Settings2, action: () => addNode("config") },
    { label: "视频", icon: Video, action: () => addNode("video") },
    { label: "音频", icon: AudioLines, action: () => addNode("audio") },
    { label: "分组", icon: Layers, action: groupSelected },
  ];

  // 双击「新建节点」菜单只放真实可用的节点类型（已删除的导演台/主体/时间线等不出现）
  const createMenuItems: { label: string; icon: typeof Type; type: NodeType }[] = [
    { label: "文本", icon: Type, type: "text" },
    { label: "图片", icon: ImageIcon, type: "image" },
    { label: "视频", icon: Video, type: "video" },
    { label: "音频", icon: AudioLines, type: "audio" },
    { label: "生成配置", icon: Settings2, type: "config" },
  ];

  const contextItems: { label: string; icon: typeof Type; action: (at: { x: number; y: number }) => void }[] = [
    { label: "文本", icon: Type, action: (at) => addNode("text", at) },
    { label: "图片", icon: ImageIcon, action: (at) => addNode("image", at) },
    { label: "视频", icon: Video, action: (at) => addNode("video", at) },
    { label: "音频", icon: AudioLines, action: (at) => addNode("audio", at) },
    { label: "生成配置", icon: Settings2, action: (at) => addNode("config", at) },
    { label: "工具箱", icon: LayoutGrid, action: () => setPanel("toolbox") },
    { label: "图层编辑", icon: Layers, action: () => setPanel("layers") },
  ];

  if (stateQuery.isPending) {
    return (
      <div className="flex h-dvh items-center justify-center bg-[#0a0a0b] text-sm text-zinc-400">
        <Loader2 className="mr-2 animate-spin" size={18} /> 正在打开画布…
      </div>
    );
  }
  if (stateQuery.isError && !server) {
    // 全屏失败只允许出现在「从未成功加载过」时：画布一旦有数据，
    // 后台同步再失败也只是顶部一条自动重试提示（见主渲染末尾），
    // 绝不整页接管——单个视频的播放/加载问题更不可能冒泡到这里。
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3 bg-[#0a0a0b] px-6 text-center">
        <p className="text-sm text-zinc-300">画布加载失败，正在自动重试…</p>
        <button
          type="button"
          onClick={() => stateQuery.refetch()}
          className="rounded-lg bg-zinc-800 px-4 py-2 text-sm text-white"
        >
          重新加载
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[#0a0a0b] text-zinc-100">
      {/* ===== 顶部栏 ===== */}
      <header data-ui className="z-30 flex h-12 shrink-0 items-center gap-2 px-3 sm:gap-4 sm:px-4">
        <input
          aria-label="项目名称"
          {...FIELDS.saveCanvas.name}
          value={projectName}
          onChange={(e) => {
            setProjectName(e.target.value);
            scheduleSave(canvas, e.target.value || "未命名项目");
          }}
          className="w-28 min-w-0 rounded-md bg-transparent px-1 text-sm font-medium outline-none hover:bg-zinc-800 focus:bg-zinc-800 sm:w-36"
        />
        <button type="button" aria-label="切换或管理项目" data-popover-toggle onClick={() => togglePanel("projects")} className="shrink-0 rounded-md p-1 text-zinc-500 hover:bg-zinc-800">
          <ChevronDown size={14} />
        </button>
        <button
          type="button"
          data-popover-toggle onClick={() => togglePanel("assets")}
          className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-sm text-zinc-300 hover:bg-zinc-800 sm:flex"
        >
          <LayoutGrid size={15} /> 资产管理
        </button>
        <button
          type="button"
          data-popover-toggle onClick={() => togglePanel("projects")}
          className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-sm text-zinc-300 hover:bg-zinc-800 sm:flex"
        >
          <FolderOpen size={15} /> 项目列表
        </button>
        <button
          type="button"
          data-popover-toggle onClick={() => togglePanel("prompts")}
          className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-sm text-zinc-300 hover:bg-zinc-800 md:flex"
        >
          <Sparkles size={15} /> 提示词库
        </button>
        <span className="hidden text-xs text-zinc-600 md:block">
          {saveState === "saving" ? "保存中…" : saveState === "error" ? "保存失败" : "已保存"}
        </span>
        {server?.buildStamp && server.buildStamp !== CLIENT_BUILD_STAMP ? (
          <button
            type="button"
            className="shrink-0 rounded-md bg-amber-950/70 px-2 py-1 text-xs text-amber-300 hover:bg-amber-900/70"
            onClick={() => showNotice(`页面版本（${CLIENT_BUILD_STAMP}）与服务版本（${server.buildStamp}）不一致：当前页面是更新前缓存的旧版，生成行为可能还是旧逻辑。请完全关闭这个画布页面后重新打开，再重试生成；节点上已有的失败提示是旧版留下的，不代表新版又失败了。`)}
          >
            页面是旧版，点此看说明
          </button>
        ) : (
          <span className="hidden shrink-0 font-mono text-[10px] text-zinc-700 lg:block" title="页面/服务构建版本（两边一致才是最新版）">
            {CLIENT_BUILD_STAMP}
          </span>
        )}
        <div className="flex-1" />
        <div className="flex items-center rounded-full bg-[#1e1e20] px-1 py-0.5">
          <button type="button" aria-label="搜索节点" data-popover-toggle onClick={() => togglePanel("search")} className="rounded-full p-1.5 text-zinc-300 hover:bg-zinc-700">
            <Search size={16} />
          </button>
          <button type="button" aria-label="生成历史" data-popover-toggle onClick={() => togglePanel("history")} className="rounded-full p-1.5 text-zinc-300 hover:bg-zinc-700">
            <History size={16} />
          </button>
        </div>
        <button
          type="button"
          aria-label="查看账号额度与用量明细"
          data-popover-toggle onClick={() => togglePanel("usage")}
          className="flex items-center gap-1.5 rounded-full bg-[#1e1e20] px-3 py-1.5 text-sm font-medium hover:bg-zinc-800"
          title="账号额度与本画布消耗（点击看明细）"
        >
          <Sparkles size={14} className="text-[#f5c518]" />
          {server?.balance ? (
            <span className="whitespace-nowrap text-xs">
              <span className="text-zinc-400">周额度剩 </span>
              <span className="font-mono font-semibold">{server.balance.weeklyUsedPercent != null ? `${100 - server.balance.weeklyUsedPercent}%` : "—"}</span>
              {server.balance.additionalLeftLabel && (
                <><span className="text-zinc-400"> + 额外 </span><span className="font-mono font-semibold">{server.balance.additionalLeftLabel}</span></>
              )}
            </span>
          ) : (
            <span className="whitespace-nowrap text-xs"><span className="text-zinc-400">已消耗 </span><span className="font-mono">{usageTotal}</span></span>
          )}
        </button>
        <button
          type="button"
          aria-label="打开 Agent 面板"
          onClick={() => setAgentOpen((o) => !o)}
          className="rounded-full bg-[#1e1e20] p-2 text-zinc-200 hover:bg-zinc-800 lg:hidden"
        >
          <MessageSquarePlus size={16} />
        </button>
      </header>

      <div className="relative flex min-h-0 flex-1">
        {/* ===== 左侧功能模块 ===== */}
        <nav data-ui aria-label="功能模块" className="z-20 flex shrink-0 items-start gap-1 px-2 pt-6 sm:px-3">
          <div className="scroll-thin flex max-h-[calc(100dvh-5rem)] flex-col items-center gap-1 overflow-y-auto rounded-2xl bg-[#171718] p-1.5">
            {railItems.map((item) => (
              <button
                key={item.label}
                type="button"
                aria-label={`新建${item.label}`}
                onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: item.label, x: r.right + 10, y: r.top + r.height / 2 }); }}
                onMouseLeave={() => setRailTip(null)}
                onClick={item.action}
                className="flex h-10 w-10 items-center justify-center rounded-xl text-zinc-300 hover:bg-zinc-800 hover:text-white"
              >
                <item.icon size={19} />
              </button>
            ))}
            <div className="relative">
              <button
                type="button"
                aria-label="更多功能"
                onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: "更多", x: r.right + 10, y: r.top + r.height / 2 }); }}
                onMouseLeave={() => setRailTip(null)}
                data-popover-toggle onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setPanel(null); setContextMenu(null); setCreateMenu(null); setConnectMenu(null); setMergePanel(null); setRefMenuOpen(false); setMoreOpen((o) => (o ? null : { x: r.right + 8, y: r.top })); }}
                className="flex h-10 w-10 items-center justify-center rounded-xl text-zinc-300 hover:bg-zinc-800 hover:text-white"
              >
                <MoreHorizontal size={19} />
              </button>
              {moreOpen && (
                <div data-ui data-popover className="fixed z-40 w-44 rounded-xl border border-zinc-800 bg-[#262628] p-1.5 shadow-2xl" style={{ left: moreOpen.x, top: Math.min(moreOpen.y, window.innerHeight - 300) }}>
                  {[
                    { label: "图层编辑", icon: Layers, fn: () => setPanel("layers") },
                    { label: "工具箱", icon: LayoutGrid, fn: () => setPanel("toolbox") },
                    { label: "整理画布", icon: RotateCcw, fn: arrange },
                    { label: "提示词库", icon: Sparkles, fn: () => setPanel("prompts") },
                    { label: "项目管理", icon: FolderOpen, fn: () => setPanel("projects") },
                    { label: "快捷键", icon: Keyboard, fn: () => setPanel("shortcuts") },
                  ].map((m) => (
                    <button
                      key={m.label}
                      type="button"
                      onClick={() => { m.fn(); setMoreOpen(null); }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-200 hover:bg-zinc-700"
                    >
                      <m.icon size={16} /> {m.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="my-1 h-px w-7 bg-zinc-800" />
            <button
              type="button"
              aria-label="资产库"
              onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: "资产库", x: r.right + 10, y: r.top + r.height / 2 }); }}
              onMouseLeave={() => setRailTip(null)}
              data-popover-toggle onClick={() => togglePanel("assets")}
              className={`flex h-10 w-10 items-center justify-center rounded-xl hover:bg-zinc-800 hover:text-white ${panel === "assets" ? "bg-zinc-800 text-white" : "text-zinc-300"}`}
            >
              <FolderOpen size={19} />
            </button>
            <button
              type="button"
              aria-label="上传本地文件"
              onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: "上传", x: r.right + 10, y: r.top + r.height / 2 }); }}
              onMouseLeave={() => setRailTip(null)}
              onClick={() => { replaceTargetRef.current = null; fileInputRef.current?.click(); }}
              className="flex h-10 w-10 items-center justify-center rounded-xl text-zinc-300 hover:bg-zinc-800 hover:text-white"
            >
              <Upload size={19} />
            </button>
          </div>
        </nav>
        {railTip && (
          <div
            aria-hidden="true"
            className="pointer-events-none fixed z-50 -translate-y-1/2 whitespace-nowrap rounded-lg border border-zinc-700 bg-[#262628] px-2.5 py-1.5 text-xs text-zinc-100 shadow-2xl"
            style={{ left: railTip.x, top: railTip.y }}
          >
            {railTip.label}
          </div>
        )}

        {/* ===== 中央画布 ===== */}
        <main
          ref={canvasRef}
          aria-label="画布区"
          className={`${canvas.background === "dots" ? "canvas-dots" : ""} relative min-w-0 flex-1 touch-none overflow-hidden`}
          style={{
            cursor: panning ? "grabbing" : spaceHeld || toolMode === "hand" ? "grab" : "default",
            ...(canvas.background === "grid"
              ? { backgroundColor: "#0a0a0b", backgroundImage: "linear-gradient(#232324 1px, transparent 1px), linear-gradient(90deg, #232324 1px, transparent 1px)", backgroundSize: `${26 * view.scale}px ${26 * view.scale}px`, backgroundPosition: `${view.x}px ${view.y}px` }
              : canvas.background === "blank"
                ? { backgroundColor: "#0a0a0b" }
                : { backgroundSize: `${26 * view.scale}px ${26 * view.scale}px`, backgroundPosition: `${view.x}px ${view.y}px` }),
          }}
          onPointerDownCapture={onMiddlePanPointerDownCapture}
          onMouseDownCapture={(e) => { if (e.button === 1) e.preventDefault(); }}
          onAuxClick={(e) => { if (e.button === 1) e.preventDefault(); }}
          onPointerDown={onCanvasPointerDown}
          onWheel={onWheel}
          onContextMenu={(e) => {
            if ((e.target as HTMLElement).closest("[data-node-id], [data-ui]")) return;
            e.preventDefault();
            setCreateMenu(null);
            setPanel(null); setMergePanel(null); setRefMenuOpen(false); setMoreOpen(null);
            setContextMenu(openCreateMenu(e.clientX, e.clientY));
          }}
          onDoubleClick={(e) => {
            // 双击已有节点/UI 不触发（节点自身的编辑行为优先）；双击空白在双击位置弹出「新建节点」菜单
            if ((e.target as HTMLElement).closest("[data-node-id], [data-ui]")) return;
            setContextMenu(null);
            setConnectMenu(null);
            setPanel(null); setMergePanel(null); setRefMenuOpen(false); setMoreOpen(null);
            setCreateMenu(openCreateMenu(e.clientX, e.clientY));
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const w = screenToWorld(e.clientX, e.clientY);
            void uploadFiles(e.dataTransfer.files, w);
          }}
        >
          <div
            className="absolute left-0 top-0 origin-top-left"
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          >
            {!hideEdges && (
              <svg className="pointer-events-none absolute overflow-visible" width="1" height="1" aria-hidden="true">
                {canvas.edges.map((edge) => {
                  const d = edgePath(edge);
                  if (!d) return null;
                  const isSelEdge = selectedEdge === edge.id;
                  return (
                    <g key={edge.id}>
                      <path
                        d={d} fill="none" stroke="transparent" strokeWidth={16 / view.scale}
                        style={{ pointerEvents: "stroke", cursor: "pointer" }}
                        onPointerDown={(e) => { if (e.button !== 0) return; e.stopPropagation(); setSelectedEdge(edge.id); setSelected([]); }}
                      >
                        <title>点击选中连线，Delete 删除</title>
                      </path>
                      <path d={d} fill="none" stroke={isSelEdge ? "#f87171" : relatedIds && (selected.includes(edge.from) || selected.includes(edge.to)) ? "#f5c518" : "#3b82f6"} strokeWidth={(isSelEdge ? 3.4 : 2) / view.scale + 0.6} opacity={relatedIds && !(selected.includes(edge.from) || selected.includes(edge.to)) && !isSelEdge ? 0.25 : 0.95} />
                      <circle cx={nodeById.get(edge.to)?.x ?? 0} cy={(nodeById.get(edge.to)?.y ?? 0) + 60} r={4} fill={isSelEdge ? "#f87171" : "#3b82f6"} />
                    </g>
                  );
                })}
                {connectLine && nodeById.get(connectLine.fromId) && (
                  <path
                    d={`M ${(nodeById.get(connectLine.fromId)?.x ?? 0) + (nodeById.get(connectLine.fromId)?.w ?? 0)} ${(nodeById.get(connectLine.fromId)?.y ?? 0) + 60} L ${connectLine.x} ${connectLine.y}`}
                    fill="none" stroke="#f5c518" strokeWidth={2} strokeDasharray="6 4"
                  />
                )}
              </svg>
            )}
            {(snapGuide.x !== undefined || snapGuide.y !== undefined) && (
              <svg className="pointer-events-none absolute overflow-visible" width="1" height="1" aria-hidden="true">
                {snapGuide.x !== undefined && <line x1={snapGuide.x} y1={-4000} x2={snapGuide.x} y2={4000} stroke="#f5c518" strokeWidth={1 / view.scale} strokeDasharray="6 4" />}
                {snapGuide.y !== undefined && <line x1={-4000} y1={snapGuide.y} x2={4000} y2={snapGuide.y} stroke="#f5c518" strokeWidth={1 / view.scale} strokeDasharray="6 4" />}
              </svg>
            )}
            {boxSelect && (
              <div className="pointer-events-none absolute border border-[#3b82f6] bg-[#3b82f6]/10" style={{
                left: Math.min(boxSelect.x1, boxSelect.x2), top: Math.min(boxSelect.y1, boxSelect.y2),
                width: Math.abs(boxSelect.x2 - boxSelect.x1), height: Math.abs(boxSelect.y2 - boxSelect.y1),
              }} />
            )}
            {canvas.nodes.map((node) => (
              <NodeCard
                key={node.id}
                node={node}
                allNodes={canvas.nodes}
                edges={canvas.edges}
                selected={selected.includes(node.id)}
                expanded={selected.length === 1 && selected[0] === node.id}
                viewSig={`${view.x}|${view.y}|${view.scale}`}
                onPointerDown={onNodePointerDown}
                onPortPointerDown={onPortPointerDown}
                onUpdate={(patch) => updateNode(node.id, patch)}
                onGenerateImage={() => generateImage.mutate(node)}
                onGenerateVideo={() => requestVideo.mutate(node)}
                onAiText={(mode) => aiText.mutate({ node, mode })}
                onUpload={() => { replaceTargetRef.current = node.id; fileInputRef.current?.click(); }}
                generating={generateImage.isPending || requestVideo.isPending || aiText.isPending || batchGenerate.isPending}
                dimmed={relatedIds !== null && !relatedIds.has(node.id)}
                onResizePointerDown={onResizePointerDown}
                onBatchGenerate={() => batchGenerate.mutate(node)}
                onCropToNew={(items) => {
                  void (async () => {
                    const specs: { type: NodeType; at: { x: number; y: number }; patch?: Partial<CanvasNode> }[] = [];
                    for (const [i, item] of items.entries()) {
                      const res = await api.uploadAsset({ dataBase64: item.dataUrl.split(",")[1] ?? "", mimeType: "image/png", filename: `${node.title}-${item.suffix}.png` });
                      if (res.ok && res.kind) {
                        specs.push({
                          type: "image",
                          at: { x: node.x + node.w + 220 + (i % 2) * 380, y: node.y + 120 + Math.floor(i / 2) * 440 },
                          patch: { title: `${node.title} ${item.suffix}`, blobKey: res.blobKey, url: res.url, contentType: res.contentType, prompt: node.prompt },
                        });
                      } else showNotice(res.error ?? "保存失败");
                    }
                    if (specs.length) {
                      addNodesBatch(specs);
                      showNotice(specs.length > 1 ? `已生成 ${specs.length} 个图片节点` : `${items[0]?.suffix ?? "处理"}结果已生成新节点`);
                    }
                  })();
                }}
                onMultiAngle={() => {
                  const angles = ["front view", "side profile view", "back view", "three-quarter view"];
                  const labels = ["正面", "侧面", "背面", "四分之三"];
                  const created = addNodesBatch(angles.map((angle, i) => ({
                    type: "image" as NodeType,
                    at: { x: node.x + node.w + 220 + (i % 2) * 380, y: node.y + 120 + Math.floor(i / 2) * 440 },
                    patch: {
                      title: `${node.title} ${labels[i]}`,
                      prompt: `${node.prompt || node.title}, same subject, ${angle}, consistent appearance and outfit, plain background`,
                      status: "generating" as const,
                    },
                  })));
                  showNotice("多角度生成中：依次生成正面/侧面/背面/四分之三共 4 张");
                  void (async () => {
                    // 等新节点落库后再逐个生成，避免服务端找不到节点
                    await new Promise((r) => setTimeout(r, 1000));
                    let okCount = 0;
                    for (const target of created) {
                      try {
                        const res = await api.generateImage({ nodeId: target.id, prompt: target.prompt ?? "", orientation: target.ratio ?? "landscape" });
                        if (res.ok) okCount += 1;
                      } catch { /* 单张失败继续其余 */ }
                    }
                    showNotice(okCount === created.length ? "多角度 4 张已生成" : `多角度生成完成 ${okCount}/${created.length} 张，失败的可在节点内重试`);
                    void queryClient.invalidateQueries({ queryKey: ["state"] });
                  })();
                }}
                onRetryMerge={() => {
                  const sources = (node.clips ?? [])
                    .map((id) => nodeById.get(id))
                    .filter((n): n is CanvasNode => Boolean(n && n.url));
                  if (sources.length >= 2) {
                    mergeVideos.mutate({ nodes: sources, targetNodeId: node.id });
                  } else {
                    showNotice("原片段节点已不在画布上，无法重新合成");
                  }
                }}
                onExtractFrame={() => { void extractFrameDownstream(node, { x: node.x + node.w + 220, y: node.y + 120 }); }}
                onAddReference={() => { refUploadTargetRef.current = node; refFileInputRef.current?.click(); }}
                onRemoveRef={(refNodeId, label) => removeRefFromNode(node.id, refNodeId, label)}
                onDelete={() => deleteNodes([node.id])}
                onDuplicate={() => duplicateNodes([node.id])}
              />
            ))}
          </div>

          {canvas.nodes.length === 0 && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6">
              <div className="text-center">
                <p className="text-lg font-medium text-zinc-300">双击画布空白处即可在该位置新建节点；也可以从左侧添加：图片 / 文本 / 生成配置 / 视频 / 音频 / 分组；拖空白可框选多个节点，按住鼠标中键拖动可平移画布，拖节点右侧蓝点到空白处可创建下游节点</p>
                <p className="mt-2 text-sm text-zinc-500">也可以在右侧直接告诉 Agent 你想做什么，产物会自动落到画布上</p>
              </div>
            </div>
          )}

          {/* 多选批量操作条（单选时用节点自身的浮动工具条 + 生成面板） */}
          {selected.length > 1 && (
            <div data-ui className="absolute left-1/2 top-3 z-20 flex max-w-[94%] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-2xl border border-zinc-800 bg-[#262628] px-2 py-1 shadow-2xl">
              <span className="px-1 text-xs text-zinc-400">已选 {selected.length}</span>
              {selectedVideoClips.length >= 2 && (
                <button
                  type="button"
                  disabled={mergeVideos.isPending}
                  onClick={() => { setPanel(null); setMoreOpen(null); setContextMenu(null); setCreateMenu(null); setConnectMenu(null); setMergeDurations({}); setMergePanel({ ids: selectedVideoClips.map((n) => n.id) }); }}
                  className="flex items-center gap-1 rounded-full bg-[#f5c518] px-2.5 py-1 text-xs font-semibold text-zinc-900 hover:bg-[#ffd83d] disabled:opacity-50"
                >
                  <Clapperboard size={14} /> 合成一条视频（{selectedVideoClips.length} 段）
                </button>
              )}
              {selectedImages.length >= 2 && (
                <span className="relative">
                  <button
                    type="button"
                    aria-expanded={refMenuOpen}
                    data-popover-toggle
                    onClick={() => setRefMenuOpen((o) => !o)}
                    className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
                  >
                    <Sparkles size={14} className="text-[#f5c518]" /> 一起作参考生成（{selectedImages.length} 张）
                  </button>
                  {refMenuOpen && (
                    <span data-popover className="absolute left-0 top-full z-30 mt-1 block w-52 rounded-xl border border-zinc-700 bg-[#262628] p-1.5 shadow-2xl">
                      <button type="button" onClick={() => createMultiRefNode("image")} className="block w-full rounded-lg px-2.5 py-2 text-left text-xs text-zinc-100 hover:bg-zinc-700">
                        参考生图<span className="block text-[11px] text-zinc-500">建生成配置，全部图片连线作参考</span>
                      </button>
                      <button type="button" onClick={() => createMultiRefNode("video")} className="block w-full rounded-lg px-2.5 py-2 text-left text-xs text-zinc-100 hover:bg-zinc-700">
                        参考生视频<span className="block text-[11px] text-zinc-500">全部图片作参考图，不自动设首帧</span>
                      </button>
                    </span>
                  )}
                </span>
              )}
              {selected.length === 1 && nodeById.get(selected[0] ?? "")?.url && (
                <button
                  type="button"
                  aria-label="下载选中素材"
                  onClick={() => {
                    const target = nodeById.get(selected[0] ?? "");
                    if (target) void downloadMediaFile(target);
                  }}
                  className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
                >
                  <Download size={14} /> 下载
                </button>
              )}
              <button type="button" onClick={() => duplicateNodes(selected)} className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700">
                <Copy size={14} /> 复制
              </button>
              <button
                type="button"
                onClick={() => {
                  const sel = canvas.nodes.filter((n) => selected.includes(n.id));
                  const preset = {
                    id: uid("p"),
                    name: `工具组 ${canvas.presets.length + 1}（${sel.map((n) => n.title).join("、").slice(0, 24)}）`,
                    nodes: sel.map((n) => ({ ...n, x: n.x - Math.min(...sel.map((s) => s.x)), y: n.y - Math.min(...sel.map((s) => s.y)) })),
                    edges: canvas.edges.filter((e) => selected.includes(e.from) && selected.includes(e.to)),
                  };
                  commit({ ...canvas, presets: [...canvas.presets, preset] });
                  showNotice("已存入工具箱，可在「更多 → 工具箱」复用");
                }}
                className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
              >
                <LayoutGrid size={14} /> 存工具箱
              </button>
              <button
                type="button"
                onClick={() => {
                  const sel = canvas.nodes.filter((n) => selected.includes(n.id));
                  if (!sel.length) return;
                  const minX = Math.min(...sel.map((n) => n.x)) - 24;
                  const minY = Math.min(...sel.map((n) => n.y)) - 44;
                  const maxX = Math.max(...sel.map((n) => n.x + n.w)) + 24;
                  const group: CanvasNode = { id: uid("n"), type: "group", x: minX, y: minY, w: Math.min(900, maxX - minX), title: `分组 ${canvas.nodes.filter((n) => n.type === "group").length + 1}`, status: "idle", sceneJson: JSON.stringify(sel.map((n) => n.id)) };
                  knownIdsRef.current?.add(group.id);
                  commit({ ...canvas, nodes: [group, ...canvas.nodes] });
                  showNotice("已分组，拖动分组框可整体移动组内节点");
                }}
                className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
              >
                <Layers size={14} /> 分组
              </button>
              <button type="button" onClick={() => deleteNodes(selected)} className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-red-300 hover:bg-zinc-700">
                <Trash2 size={14} /> 删除
              </button>
              <button type="button" aria-label="取消选择" onClick={() => { setSelected([]); setRefMenuOpen(false); }} className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-700">
                <X size={14} /> 取消选择
              </button>
            </div>
          )}

          {/* 多视频合成面板 */}
          {mergePanel && (
            <div data-ui data-popover className="absolute left-1/2 top-16 z-30 w-[min(420px,94%)] -translate-x-1/2 rounded-2xl border border-zinc-700 bg-[#262628] p-3 shadow-2xl" role="dialog" aria-label="合成一条视频">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">合成一条视频</h2>
                <button type="button" aria-label="关闭合成面板" onClick={() => setMergePanel(null)} className="rounded-full p-1 text-zinc-400 hover:bg-zinc-700 hover:text-white">
                  <X size={15} />
                </button>
              </div>
              <p className="mt-1 text-xs text-zinc-400">按下面顺序首尾拼接成一个文件（服务端拼接转码）。用上下箭头调整顺序。</p>
              <ul className="scroll-thin mt-2 max-h-[46vh] space-y-1.5 overflow-y-auto">
                {mergePanel.ids.map((id, i) => {
                  const node = nodeById.get(id);
                  if (!node) return null;
                  const dur = mergeDurations[id];
                  return (
                    <li key={id} className="flex items-center gap-2 rounded-xl bg-[#1e1e20] px-2 py-1.5">
                      <span className="w-5 shrink-0 text-center font-mono text-xs text-zinc-400">{i + 1}</span>
                      {node.posterUrl ? (
                        // 缩略图用海报帧静态图：直连视频在生产 WebView 里
                        // 连元数据都读不出来（时长会永远卡在读取中），
                        // 时长直接用节点已存的 duration。
                        <img
                          src={node.posterUrl}
                          alt={`片段 ${node.title}`}
                          draggable={false}
                          className="h-9 w-16 shrink-0 rounded-md bg-black object-cover"
                        />
                      ) : node.url ? (
                        <span className="flex h-9 w-16 shrink-0 items-center justify-center rounded-md bg-black">
                          <Video size={14} className="text-zinc-600" />
                        </span>
                      ) : null}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-zinc-100">{node.title}</span>
                        <span className="block text-[11px] text-zinc-500">{(dur ?? node.duration) != null ? `约 ${dur ?? node.duration} 秒` : "时长未知"}</span>
                      </span>
                      <button
                        type="button"
                        aria-label={`上移片段 ${node.title}`}
                        disabled={i === 0}
                        onClick={() => setMergePanel((p) => {
                          if (!p) return p;
                          const ids = [...p.ids];
                          const tmp = ids[i - 1]; ids[i - 1] = ids[i] ?? ""; ids[i] = tmp ?? "";
                          return { ids };
                        })}
                        className="rounded-md p-1 text-zinc-300 hover:bg-zinc-700 disabled:opacity-30"
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        aria-label={`下移片段 ${node.title}`}
                        disabled={i === mergePanel.ids.length - 1}
                        onClick={() => setMergePanel((p) => {
                          if (!p) return p;
                          const ids = [...p.ids];
                          const tmp = ids[i + 1]; ids[i + 1] = ids[i] ?? ""; ids[i] = tmp ?? "";
                          return { ids };
                        })}
                        className="rounded-md p-1 text-zinc-300 hover:bg-zinc-700 disabled:opacity-30"
                      >
                        <ArrowDown size={14} />
                      </button>
                    </li>
                  );
                })}
              </ul>
              <div className="mt-3 flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-400">
                  共 {mergePanel.ids.length} 段
                  {mergePanel.ids.every((id) => (mergeDurations[id] ?? nodeById.get(id)?.duration) != null)
                    ? ` · 总时长约 ${Math.round(mergePanel.ids.reduce((sum, id) => sum + (mergeDurations[id] ?? nodeById.get(id)?.duration ?? 0), 0) * 10) / 10} 秒`
                    : ""}
                </span>
                <button
                  type="button"
                  disabled={mergeVideos.isPending}
                  onClick={() => {
                    const nodes = mergePanel.ids
                      .map((id) => nodeById.get(id))
                      .filter((n): n is CanvasNode => Boolean(n));
                    if (nodes.length >= 2) mergeVideos.mutate({ nodes });
                  }}
                  className="flex items-center gap-1.5 rounded-full bg-[#f5c518] px-4 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-[#ffd83d] disabled:opacity-50"
                >
                  {mergeVideos.isPending ? <Loader2 size={13} className="animate-spin" /> : <Clapperboard size={13} />}
                  {mergeVideos.isPending ? "合成中，服务端拼接转码…" : "确认合成"}
                </button>
              </div>
            </div>
          )}

          {/* 右键新建菜单 */}
          {contextMenu && (
            <div
              data-ui
              data-popover
              className="scroll-thin fixed z-40 max-h-[calc(100dvh-16px)] w-56 overflow-y-auto rounded-2xl border border-zinc-800 bg-[#262628] p-2 shadow-2xl"
              style={clampMenuPos(contextMenu.sx, contextMenu.sy, 224, 400)}
            >
              <p className="px-2.5 pb-1.5 pt-1 text-xs text-zinc-500">新建节点</p>
              {contextItems.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => { item.action({ x: contextMenu.wx, y: contextMenu.wy }); setContextMenu(null); }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
                >
                  <item.icon size={16} className="text-zinc-400" /> {item.label}
                </button>
              ))}
              <div className="my-1.5 h-px bg-zinc-700" />
              <button
                type="button"
                onClick={() => { pendingInsertRef.current = { x: contextMenu.wx, y: contextMenu.wy }; setPanel("assets"); setContextMenu(null); }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
              >
                <FolderOpen size={16} className="text-zinc-400" /> 从资产库选择
              </button>
              <button
                type="button"
                onClick={() => { pendingInsertRef.current = { x: contextMenu.wx, y: contextMenu.wy }; replaceTargetRef.current = null; fileInputRef.current?.click(); setContextMenu(null); }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
              >
                <Upload size={16} className="text-zinc-400" /> 本地上传
              </button>
            </div>
          )}

          {/* 双击空白：新建节点菜单（样式对标即梦双击菜单） */}
          {createMenu && (
            <div
              data-ui
              data-popover
              role="menu"
              aria-label="新建节点菜单"
              className="scroll-thin fixed z-40 max-h-[calc(100dvh-16px)] w-56 overflow-y-auto rounded-2xl border border-zinc-800 bg-[#262628] p-2 shadow-2xl"
              style={clampMenuPos(createMenu.sx, createMenu.sy, 224, 330)}
            >
              <p className="px-2.5 pb-1.5 pt-1 text-xs text-zinc-500">新建节点</p>
              {createMenuItems.map((item) => (
                <button
                  key={item.type}
                  type="button"
                  role="menuitem"
                  aria-label={`新建${item.label}节点`}
                  onClick={() => { createNodeAtPoint(item.type, { x: createMenu.wx, y: createMenu.wy }); setCreateMenu(null); }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
                >
                  <item.icon size={16} className="text-zinc-400" /> {item.label}
                </button>
              ))}
              <div className="my-1.5 h-px bg-zinc-700" />
              <button
                type="button"
                role="menuitem"
                aria-label="从资产库选择"
                onClick={() => { pendingInsertRef.current = { x: createMenu.wx, y: createMenu.wy }; setPanel("assets"); setCreateMenu(null); }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
              >
                <FolderOpen size={16} className="text-zinc-400" /> 从资产库选择
              </button>
              <button
                type="button"
                role="menuitem"
                aria-label="本地上传"
                onClick={() => { pendingInsertRef.current = { x: createMenu.wx, y: createMenu.wy }; replaceTargetRef.current = null; fileInputRef.current?.click(); setCreateMenu(null); }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
              >
                <Upload size={16} className="text-zinc-400" /> 本地上传
              </button>
            </div>
          )}

          {/* 拖连线到空白：创建下一个节点 */}
          {connectMenu && nodeById.get(connectMenu.fromId) && (() => {
            const source = nodeById.get(connectMenu.fromId) as CanvasNode;
            const at = { x: connectMenu.wx, y: connectMenu.wy - 60 };
            type Opt = { label: string; desc: string; icon: typeof Type; run: () => void };
            const opts: Opt[] = source.type === "image" ? [
              { label: "视频生成（图生视频）", desc: "这张图连线作参考图传入，不自动设首帧", icon: Video, run: () => createDownstream(source.id, "video", at, { title: `${source.title} 动起来`, prompt: "" }) },
              { label: "图片变体（重新生成）", desc: "继承原提示词重新生成，不带原图参考", icon: ImageIcon, run: () => createDownstream(source.id, "image", at, { title: `${source.title} 变体`, prompt: source.prompt ?? "" }) },
              { label: "文本（反推提示词）", desc: "视觉分析这张图，反推可复用提示词", icon: Type, run: () => {
                const target = createDownstream(source.id, "text", at, { title: `${source.title} 反推提示词`, text: "正在视觉分析图片并反推提示词…", status: "generating" });
                void (async () => {
                  try {
                    if (!source.url) throw new Error("这张图还没有画面可分析");
                    const payload = await refPayloadForNode(source);
                    await new Promise((r) => setTimeout(r, 1000));
                    const res = await api.reverseImagePrompt({ nodeId: target.id, title: source.title, imageNodeId: source.id, dataBase64: payload.dataBase64 });
                    if (!res.ok) throw new Error(res.error ?? "反推失败");
                    showNotice("提示词已反推到文本节点");
                  } catch (e) {
                    showNotice(e instanceof Error ? e.message : "反推失败");
                  }
                  void queryClient.invalidateQueries({ queryKey: ["state"] });
                })();
              } },
              { label: "音频（配音参考）", desc: "为这张图配旁白/BGM 说明", icon: AudioLines, run: () => createDownstream(source.id, "audio", at, { title: `${source.title} 配音`, text: "" }) },
            ] : source.type === "text" ? [
              { label: "图片生成", desc: "文本自动填入生图提示词", icon: ImageIcon, run: () => createDownstream(source.id, "image", at, { prompt: source.text ?? "" }) },
              { label: "视频生成", desc: "文本自动填入视频提示词", icon: Video, run: () => createDownstream(source.id, "video", at, { prompt: source.text ?? "" }) },
              { label: "生成配置（批量）", desc: "汇总上游文本批量生成", icon: Settings2, run: () => createDownstream(source.id, "config", at, { prompt: "" }) },
              { label: "文本改写", desc: "复制文本继续改写/扩写", icon: Type, run: () => createDownstream(source.id, "text", at, { text: source.text ?? "" }) },
            ] : source.type === "video" ? [
              { label: "视频延长（续写）", desc: "继承提示词继续下一段", icon: Video, run: () => createDownstream(source.id, "video", at, { title: `${source.title} 续写`, prompt: source.prompt ?? "" }) },
              { label: "文本（记录提示词）", desc: "把这条视频的生成提示词存成文本", icon: Type, run: () => createDownstream(source.id, "text", at, { title: `${source.title} 提示词`, text: source.prompt ?? "" }) },
              { label: "图片（抽帧）", desc: "抽取视频画面成图片节点", icon: ImageIcon, run: () => { setConnectMenu(null); void extractFrameDownstream(source, at); } },
              { label: "音频（配音参考）", desc: "为这条视频配旁白/BGM", icon: AudioLines, run: () => createDownstream(source.id, "audio", at, { title: `${source.title} 配音`, text: "" }) },
            ] : source.type === "audio" ? [
              { label: "视频生成（按音频说明）", desc: "音频说明填入视频提示词，不带音频文件", icon: Video, run: () => createDownstream(source.id, "video", at, { prompt: source.text ?? "" }) },
              { label: "文本（记录台词）", desc: "把台词/旁白写成文本", icon: Type, run: () => createDownstream(source.id, "text", at, { text: source.text ?? "" }) },
            ] : [
              { label: "图片生成", desc: "新建图片节点并连线", icon: ImageIcon, run: () => createDownstream(source.id, "image", at, { prompt: source.prompt ?? source.text ?? "" }) },
              { label: "视频生成", desc: "新建视频节点并连线", icon: Video, run: () => createDownstream(source.id, "video", at, { prompt: source.prompt ?? source.text ?? "" }) },
              { label: "文本", desc: "新建文本节点并连线", icon: Type, run: () => createDownstream(source.id, "text", at, { text: source.text ?? "" }) },
            ];
            return (
              <div
                data-ui
                data-popover
                className="fixed z-40 w-64 rounded-2xl border border-zinc-800 bg-[#262628] p-2 shadow-2xl"
                style={{ left: Math.min(connectMenu.sx, window.innerWidth - 272), top: Math.min(connectMenu.sy, window.innerHeight - 340) }}
              >
                <p className="px-2.5 pb-1.5 pt-1 text-xs text-zinc-500">创建下一个节点（来自《{source.title}》）</p>
                {opts.map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={opt.run}
                    className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-zinc-700"
                  >
                    <opt.icon size={16} className="mt-0.5 shrink-0 text-zinc-400" />
                    <span className="min-w-0">
                      <span className="block text-sm text-zinc-100">{opt.label}</span>
                      <span className="block text-[11px] text-zinc-500">{opt.desc}</span>
                    </span>
                  </button>
                ))}
                <button type="button" onClick={() => setConnectMenu(null)} className="mt-1 w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-500 hover:bg-zinc-700">
                  取消（Esc）
                </button>
              </div>
            );
          })()}

          {selectedEdge && (
            <div data-ui className="absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-zinc-800 bg-[#262628] px-3 py-1.5 shadow-2xl">
              <span className="text-xs text-zinc-300">已选中连线</span>
              <button
                type="button"
                onClick={() => { commit({ ...canvas, edges: canvas.edges.filter((edge) => edge.id !== selectedEdge) }); setSelectedEdge(null); }}
                className="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs text-red-300 hover:bg-zinc-700"
              >
                <Trash2 size={13} /> 删除连线
              </button>
            </div>
          )}

          {selected.length === 0 && canvas.nodes.length > 0 && (
            <div data-ui className="pointer-events-none absolute bottom-3 left-1/2 z-10 hidden -translate-x-1/2 whitespace-nowrap rounded-full border border-zinc-800 bg-[#1e1e20]/90 px-3 py-1 text-[11px] text-zinc-400 lg:block">
              {toolMode === "select"
                ? "选择模式：拖空白框选多个节点 · Shift+点击追加 · 空格/中键+拖动平移画布"
                : "抓手模式：拖空白平移画布 · 中键拖动任意位置也可平移 · 切到「选择」可框选多个节点"}
            </div>
          )}

          {/* 左下视图控制 */}
          <div data-ui className="absolute bottom-3 left-3 z-20 flex flex-col gap-2">
            {showMinimap && (
              <Minimap nodes={canvas.nodes} onJump={(node) => locateNode(node)} />
            )}
            <div className="flex items-center gap-0.5 rounded-xl border border-zinc-800 bg-[#1e1e20] px-1.5 py-1">
              <button
                type="button"
                aria-label="选择模式：拖空白框选多个节点"
                aria-pressed={toolMode === "select"}
                title="选择模式（V）：拖空白框选多个节点"
                onClick={() => setToolMode("select")}
                className={`flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs ${toolMode === "select" ? "bg-[#3b82f6] font-semibold text-white" : "text-zinc-300 hover:bg-zinc-700"}`}
              >
                <MousePointer2 size={14} /> <span className="hidden sm:inline">选择</span>
              </button>
              <button
                type="button"
                aria-label="抓手模式：拖空白平移画布"
                aria-pressed={toolMode === "hand"}
                title="抓手模式（H）：拖空白平移画布；任意模式下空格+拖动或按住鼠标中键拖动也可平移"
                onClick={() => setToolMode("hand")}
                className={`flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs ${toolMode === "hand" ? "bg-[#3b82f6] font-semibold text-white" : "text-zinc-300 hover:bg-zinc-700"}`}
              >
                <Hand size={14} /> <span className="hidden sm:inline">抓手</span>
              </button>
              <div className="mx-0.5 h-4 w-px bg-zinc-700" />
              <button type="button" aria-label="撤销" onClick={undo} disabled={!historyRef.current.past.length} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700 disabled:opacity-30">
                <Undo2 size={15} />
              </button>
              <button type="button" aria-label="重做" onClick={redo} disabled={!historyRef.current.future.length} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700 disabled:opacity-30">
                <Redo2 size={15} />
              </button>
              <div className="mx-0.5 h-4 w-px bg-zinc-700" />
              <button type="button" aria-label="重置视图" title="重置视图" onClick={() => setView({ x: 40, y: 20, scale: 1 })} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700">
                <LocateFixed size={15} />
              </button>
              <button type="button" aria-label={hideEdges ? "显示连线" : "隐藏连线"} title={hideEdges ? "显示连线" : "隐藏连线"} onClick={() => setHideEdges((h) => !h)} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700">
                {hideEdges ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
              <button type="button" aria-label="整理画布" title="整理画布" onClick={arrange} className="hidden sm:block rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700">
                <LayoutGrid size={15} />
              </button>
              <button type="button" aria-label="画布小地图" title="小地图" onClick={() => setShowMinimap((s) => !s)} className={`hidden rounded-lg p-1.5 hover:bg-zinc-700 sm:block ${showMinimap ? "text-white" : "text-zinc-300"}`}>
                <MapIcon size={15} />
              </button>
              <div className="mx-0.5 h-4 w-px bg-zinc-700" />
              <button
                type="button" aria-label="切换画布背景" title="背景：点阵/网格/空白"
                onClick={() => commit({ ...canvas, background: canvas.background === "dots" ? "grid" : canvas.background === "grid" ? "blank" : "dots" }, { history: false })}
                className="hidden rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700 sm:block"
              >
                <Layers size={15} />
              </button>
              <input
                type="range" aria-label="缩放滑杆" min={20} max={250} value={Math.round(view.scale * 100)}
                onChange={(e) => setView((v) => ({ ...v, scale: Number(e.target.value) / 100 }))}
                className="hidden w-20 accent-zinc-400 sm:block"
              />
              <button type="button" aria-label="缩小" onClick={() => setView((v) => ({ ...v, scale: Math.max(0.2, v.scale * 0.85) }))} className="rounded-lg px-1.5 py-1 text-sm text-zinc-300 hover:bg-zinc-700">−</button>
              <span className="w-11 text-center font-mono text-xs text-zinc-400">{Math.round(view.scale * 100)}%</span>
              <button type="button" aria-label="放大" onClick={() => setView((v) => ({ ...v, scale: Math.min(2.5, v.scale * 1.18) }))} className="rounded-lg px-1.5 py-1 text-sm text-zinc-300 hover:bg-zinc-700">+</button>
            </div>
          </div>
        </main>

        {/* ===== 浮动面板（资产/搜索/历史/用量/工具箱/图层） ===== */}
        {panel && (
          <SidePanel
            panel={panel}
            canvas={canvas}
            mediaNodes={mediaNodes}
            usage={server?.usage}
            selectedNode={selected.length === 1 ? nodeById.get(selected[0] ?? "") : undefined}
            onClose={() => setPanel(null)}
            onLocate={locateNode}
            onAddFromAsset={(node) => {
              // 从双击/右键菜单打开资产库时，插入到菜单打开的位置；否则落到当前视图中心
              const pos = pendingInsertRef.current ?? centerWorld();
              pendingInsertRef.current = null;
              addNode(node.type, pos, {
                x: Math.round(pos.x - NODE_META[node.type].w / 2),
                y: Math.round(pos.y - 90),
                title: node.title, blobKey: node.blobKey, url: node.url, contentType: node.contentType, prompt: node.prompt,
              });
              showNotice("已添加到画布");
            }}
            onApplyPreset={(presetId) => {
              const preset = canvas.presets.find((p) => p.id === presetId);
              if (!preset) return;
              const pos = centerWorld();
              const idMap = new Map<string, string>();
              const nodes = preset.nodes.map((n) => {
                const id = uid("n");
                idMap.set(n.id, id);
                return { ...n, id, x: Math.round(pos.x + n.x - 160), y: Math.round(pos.y + n.y - 120), status: "idle" as const };
              });
              const edges = preset.edges
                .map((e) => ({ id: uid("e"), from: idMap.get(e.from) ?? "", to: idMap.get(e.to) ?? "" }))
                .filter((e) => e.from && e.to);
              commit({ ...canvas, nodes: [...canvas.nodes, ...nodes], edges: [...canvas.edges, ...edges] });
              setSelected(nodes.map((n) => n.id));
              setPanel(null);
              showNotice("工具组已应用到画布，补上提示词即可生成");
            }}
            onDeletePreset={(presetId) => commit({ ...canvas, presets: canvas.presets.filter((p) => p.id !== presetId) })}
            onUpdateNode={updateNode}
            showNotice={showNotice}
            balance={server?.balance ?? null}
            projects={server?.projects ?? []}
            projectId={server?.projectId ?? 0}
            onProjectsChanged={() => { versionRef.current = 0; dirtyRef.current = false; void queryClient.invalidateQueries({ queryKey: ["state"] }); }}
            onInsertPrompt={(prompt) => {
              const target = selected.map((id) => nodeById.get(id)).find((n) => n && (n.type === "image" || n.type === "video" || n.type === "config"));
              if (target) { updateNode(target.id, { prompt }); showNotice(`提示词已填入「${target.title}」`); }
              else { addNode("image", undefined, { prompt, title: "提示词生图" }); showNotice("已新建图片节点并填入提示词"); }
              setPanel(null);
            }}
            onExportProject={() => {
              const blob = new Blob([JSON.stringify({ name: projectName, canvas }, null, 2)], { type: "application/json" });
              const a = document.createElement("a");
              a.href = URL.createObjectURL(blob);
              a.download = `${projectName}.canvas.json`;
              a.click();
              URL.revokeObjectURL(a.href);
            }}
            onImportProject={() => importInputRef.current?.click()}
          />
        )}

        {/* ===== 右侧 Agent ===== */}
        <AgentPanel
          open={agentOpen}
          onClose={() => setAgentOpen(false)}
          chat={server?.chat ?? []}
          nodes={canvas.nodes}
          selectedNode={selected.length === 1 ? nodeById.get(selected[0] ?? "") : undefined}
          onUpload={() => { replaceTargetRef.current = null; fileInputRef.current?.click(); }}
          showNotice={showNotice}
          skills={[...BUILTIN_SKILLS, ...canvas.skills]}
          onSaveSkill={(skill) => commit({ ...canvas, skills: [...canvas.skills.filter((x) => x.id !== skill.id), skill] })}
          onDeleteSkill={(id) => commit({ ...canvas, skills: canvas.skills.filter((x) => x.id !== id) })}
          materialCandidates={canvas.materialCandidates}
          materialQuery={canvas.materialQuery}
          onInsertTextNode={(text) => { addNode("text", undefined, { text, title: text.slice(0, 24) || "Agent 文本" }); showNotice("已插入画布文本节点"); }}
          onPasteImage={(file) => void uploadFiles([file])}
        />
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/*,audio/*"
        multiple
        className="hidden"
        aria-label="上传本地文件"
        onChange={(e) => {
          if (e.target.files?.length) {
            void uploadFiles(
              e.target.files,
              replaceTargetRef.current ? undefined : pendingInsertRef.current ?? undefined,
              replaceTargetRef.current ?? undefined,
            );
          }
          replaceTargetRef.current = null;
          pendingInsertRef.current = null;
          e.target.value = "";
        }}
      />
      <input
        ref={refFileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        aria-label="添加参考图"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const target = refUploadTargetRef.current;
          e.target.value = "";
          refUploadTargetRef.current = null;
          if (file && target) void addReferenceFromFile(file, target);
        }}
      />
      <input
        ref={importInputRef}
        type="file"
        accept="application/json,.json"
        className="hidden"
        aria-label="导入画布 JSON"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          void (async () => {
            try {
              const parsed = JSON.parse(await file.text()) as { name?: string; canvas?: CanvasData };
              if (!parsed.canvas || !Array.isArray(parsed.canvas.nodes)) throw new Error("不是有效的画布 JSON");
              const res = await api.createProject({ name: (parsed.name ?? file.name.replace(/\.json$/, "")).slice(0, 80) || "导入项目", canvas: { ...parsed.canvas, presets: parsed.canvas.presets ?? [], skills: parsed.canvas.skills ?? [], background: parsed.canvas.background ?? "dots", materialCandidates: parsed.canvas.materialCandidates ?? [], materialQuery: parsed.canvas.materialQuery ?? "", sessionStates: parsed.canvas.sessionStates ?? [] } });
              if (res.ok) { versionRef.current = 0; dirtyRef.current = false; await queryClient.invalidateQueries({ queryKey: ["state"] }); showNotice("项目已导入并切换"); }
            } catch (err) {
              showNotice(err instanceof Error ? err.message : "导入失败");
            }
          })();
        }}
      />
      {notice && (
        <div data-ui className="fixed bottom-5 left-1/2 z-50 max-w-[90vw] -translate-x-1/2 rounded-full bg-zinc-100 px-4 py-2 text-center text-sm text-zinc-900 shadow-2xl">
          {notice}
        </div>
      )}
      {stateQuery.isError && server && (
        <div data-ui className="pointer-events-none fixed left-1/2 top-14 z-50 flex max-w-[90vw] -translate-x-1/2 items-center gap-2 rounded-full bg-zinc-800/95 px-4 py-2 text-center text-xs text-zinc-200 shadow-2xl">
          <Loader2 size={13} className="animate-spin" />
          画布同步暂时中断，正在自动重试（本地画布不受影响）
        </div>
      )}
    </div>
  );
}

/* ================= 节点卡片 =================
   常态（未单选）：只显示标题行 + 媒体缩略图/内容摘要 + 左右连接点，画布保持干净；
   单选时才在节点上方浮出工具条、下方浮出生成面板（浮层不改变节点尺寸、不挤动其他节点）。 */
// 视频画面区（2026-12-09.15）：直连地址在生产 WebView 的媒体管线里
// 播不了（定性见文件头媒体通道注释），播放改为默认且唯一走 action
// 分块通道——点播放立即开始分块取字节（带 MB 进度、单块 45 秒超时、
// 整体 120 秒看门狗），拼成本地 object URL 后自动开播，不再先试
// 直连、不再等任何超时才切换。未展开/未点播时不挂 <video> 元素、
// 不发任何视频请求，只显示服务端海报帧（无海报时显示占位），画布
// 上几十个视频节点也不会并发去挤网关和 action 通道。加载/播放的
// 一切失败都只落在本节点的失败面板里（原因 + 重新加载 + 下载），
// 绝不冒泡到画布层。object URL 若被缓存淘汰 revoke 后报错，自动
// 重新走通道加载一次，不直接判死。
function VideoFrame(props: { node: CanvasNode; expanded: boolean; onAspect: (a: number) => void }) {
  const { node } = props;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [failReason, setFailReason] = useState("");
  const [playing, setPlaying] = useState(false);
  const [objectSrc, setObjectSrc] = useState<string | null>(null);
  const [loadNote, setLoadNote] = useState("");
  const attemptRef = useRef(0);
  const wantPlayRef = useRef(false);
  const reloadOnceRef = useRef(false);
  useEffect(() => {
    setLoadFailed(false); setFailReason(""); setPlaying(false);
    setObjectSrc(null); setLoadNote("");
    wantPlayRef.current = false; reloadOnceRef.current = false;
    attemptRef.current += 1;
  }, [node.url, node.blobKey]);
  const failWith = useCallback((reason: string) => {
    setLoadNote("");
    setFailReason(reason);
    setLoadFailed(true);
  }, []);
  // 唯一的加载路径：action 分块取字节 → 本地 object URL。
  const startLoad = useCallback(() => {
    if (!node.blobKey) { failWith("这段视频缺少服务端文件引用，无法加载"); return; }
    const attempt = ++attemptRef.current;
    setLoadFailed(false);
    setFailReason("");
    setLoadNote("正在加载视频…");
    const task = loadMediaObjectUrl(node.blobKey, node.contentType ?? "video/mp4", (loaded, total) => {
      if (attemptRef.current !== attempt) return;
      setLoadNote(`正在加载视频… ${(loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`);
    });
    void withTimeout(task, 120_000, "视频加载")
      .then((url) => {
        if (attemptRef.current !== attempt) return;
        setLoadNote("");
        setObjectSrc(url);
      })
      .catch((e) => {
        if (attemptRef.current !== attempt) return;
        failWith(`视频加载失败：${e instanceof Error ? e.message : "未知错误"}`);
      });
  }, [node.blobKey, node.contentType, failWith]);
  const retryLoad = () => {
    if (node.blobKey) invalidateMediaObjectUrl(node.blobKey);
    reloadOnceRef.current = false;
    wantPlayRef.current = true;
    setObjectSrc(null);
    startLoad();
  };
  const togglePlay = () => {
    if (loadFailed) { retryLoad(); return; }
    const v = videoRef.current;
    if (!v) {
      // 还没有 <video>（未加载）：点播放 = 立即走通道加载，加载完自动开播。
      wantPlayRef.current = true;
      if (!loadNote) startLoad();
      return;
    }
    if (v.paused || v.ended) {
      wantPlayRef.current = true;
      void v.play().catch(() => undefined);
    } else {
      wantPlayRef.current = false;
      v.pause();
    }
  };
  return (
    <>
      {objectSrc ? (
        <video
          ref={videoRef}
          src={objectSrc}
          poster={node.posterUrl}
          controls={props.expanded}
          playsInline
          preload="auto"
          className={`h-full w-full object-cover ${props.expanded ? "" : "pointer-events-none"}`}
          onClick={props.expanded ? () => togglePlay() : undefined}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onPlaying={() => setPlaying(true)}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (v.videoWidth && v.videoHeight) props.onAspect(v.videoWidth / v.videoHeight);
          }}
          onLoadedData={() => {
            if (wantPlayRef.current) {
              const v = videoRef.current;
              if (v && v.paused) void v.play().catch(() => undefined);
            }
          }}
          onError={() => {
            // object URL 被缓存淘汰 revoke 后再播会报错：清掉重走一次
            // 通道；重走后仍报错才是字节/解码问题，落本节点失败面板。
            if (!reloadOnceRef.current && node.blobKey) {
              reloadOnceRef.current = true;
              invalidateMediaObjectUrl(node.blobKey);
              setObjectSrc(null);
              startLoad();
              return;
            }
            failWith("视频数据已取回但仍无法解码播放");
          }}
        />
      ) : node.posterUrl ? (
        <img
          src={node.posterUrl}
          alt={node.title}
          draggable={false}
          className="h-full w-full object-cover"
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth && img.naturalHeight) props.onAspect(img.naturalWidth / img.naturalHeight);
          }}
        />
      ) : (
        <span className="absolute inset-0 flex items-center justify-center bg-[#141415]">
          <Video size={26} className="text-zinc-700" />
        </span>
      )}
      {props.expanded && !objectSrc && !playing && !loadFailed && !loadNote && (
        <button
          type="button"
          aria-label="播放视频"
          title="播放"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); togglePlay(); }}
          className="absolute inset-0 z-10 flex items-center justify-center bg-black/25"
        >
          <span className="flex h-14 w-14 items-center justify-center rounded-full bg-black/65 text-white">
            <Play size={24} className="ml-1" />
          </span>
        </button>
      )}
      {props.expanded && loadNote && (
        <span className="pointer-events-none absolute inset-x-0 top-1.5 z-10 flex justify-center">
          <span className="flex items-center gap-1.5 rounded bg-black/70 px-2 py-0.5 text-[11px] text-zinc-200">
            <Loader2 size={11} className="animate-spin" /> {loadNote}
          </span>
        </span>
      )}
      {props.expanded && loadFailed && (
        <span className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-[#141415]/92 px-3 text-center">
          <span className="text-[11px] leading-relaxed text-zinc-400">
            视频播放失败{failReason ? `（${failReason}）` : ""}。文件本身还在，可下载后本地播放。
          </span>
          <span className="flex items-center gap-2">
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); retryLoad(); }}
              className="rounded-full bg-zinc-700 px-3 py-1 text-[11px] font-medium text-zinc-100"
            >
              重新加载
            </button>
            <button
              type="button"
              aria-label="下载视频"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); void downloadMediaFile(node); }}
              className="rounded-full bg-zinc-100 px-3 py-1 text-[11px] font-medium text-zinc-900"
            >
              下载视频
            </button>
          </span>
        </span>
      )}
    </>
  );
}

function NodeCard(props: {
  node: CanvasNode;
  allNodes: CanvasNode[];
  edges: CanvasEdge[];
  selected: boolean;
  expanded: boolean;
  viewSig: string;
  generating: boolean;
  onPointerDown: (e: React.PointerEvent, node: CanvasNode) => void;
  onPortPointerDown: (e: React.PointerEvent, node: CanvasNode) => void;
  onUpdate: (patch: Partial<CanvasNode>) => void;
  onGenerateImage: () => void;
  onGenerateVideo: () => void;
  onAiText: (mode: "expand" | "storyboard" | "polish") => void;
  onUpload: () => void;
  dimmed?: boolean;
  onResizePointerDown: (e: React.PointerEvent, node: CanvasNode) => void;
  onBatchGenerate: () => void;
  onCropToNew: (items: { dataUrl: string; suffix: string }[]) => void;
  onMultiAngle: () => void;
  onRetryMerge: () => void;
  onExtractFrame: () => void;
  onAddReference: () => void;
  onRemoveRef: (refNodeId: string, label: string) => void;
  onDelete: () => void;
  onDuplicate: () => void;
}) {
  const { node } = props;
  const meta = NODE_META[node.type];
  const Icon = meta.icon;
  const isGenerating = node.status === "generating";
  const expanded = props.expanded;

  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [adj, setAdj] = useState<{ shift: number; above: boolean }>({ shift: 0, above: false });
  const [panelW, setPanelW] = useState(560);
  const [aspect, setAspect] = useState<number | null>(null);

  useEffect(() => { setAspect(null); }, [node.url]);

  // 展开的工具条/面板贴近视口边缘时自动收进可见区：水平平移让面板不出左右界，
  // 节点下方空间不足且上方更宽裕时把面板翻到节点上方（工具条随之换到下方）。
  useLayoutEffect(() => {
    if (!expanded) {
      setAdj((p) => (p.shift === 0 && !p.above ? p : { shift: 0, above: false }));
      return;
    }
    const root = rootRef.current;
    const panel = panelRef.current;
    if (!root || !panel) return;
    const rr = root.getBoundingClientRect();
    const pr = panel.getBoundingClientRect();
    const scale = rr.width / Math.max(1, node.w) || 1;
    const fitW = Math.min(560, Math.max(300, (window.innerWidth - 16) / scale));
    setPanelW((p) => (Math.abs(p - fitW) < 1 ? p : Math.round(fitW)));
    const baseCenter = rr.left + rr.width / 2;
    const half = pr.width / 2;
    let clamped = baseCenter + adj.shift * scale;
    if (clamped - half < 8) clamped = half + 8;
    if (clamped + half > window.innerWidth - 8) clamped = window.innerWidth - 8 - half;
    const shift = (clamped - baseCenter) / scale;
    const above = window.innerHeight - rr.bottom < pr.height + 16 && rr.top > window.innerHeight - rr.bottom;
    setAdj((p) => (Math.abs(p.shift - shift) < 0.5 && p.above === above ? p : { shift, above }));
  });

  if (node.type === "group") {
    let memberCount = 0;
    try { memberCount = (JSON.parse(node.sceneJson ?? "[]") as string[]).length; } catch { memberCount = 0; }
    return (
      <div
        data-node-id={node.id}
        onPointerDown={(e) => props.onPointerDown(e, node)}
        className={`absolute cursor-grab rounded-2xl border-2 border-dashed bg-[#3b82f6]/5 active:cursor-grabbing ${props.selected ? "border-[#3b82f6]" : "border-zinc-700"}`}
        style={{ left: node.x, top: node.y, width: node.w, height: 460 }}
      >
        <div className="flex items-center gap-2 px-3 py-2">
          <Layers size={14} className="text-zinc-400" />
          <input
            aria-label="分组名称"
            {...FIELDS.saveCanvas.canvas.nodes.title}
            value={node.title}
            onChange={(e) => props.onUpdate({ title: e.target.value })}
            className="min-w-0 flex-1 bg-transparent text-sm font-medium text-zinc-200 outline-none"
          />
          <span className="text-[11px] text-zinc-500">{memberCount} 个节点 · 拖动整体移动</span>
        </div>
        <Port onPointerDown={(e) => props.onPortPointerDown(e, node)} />
      </div>
    );
  }

  const fallbackAspect = node.ratio === "portrait" ? 9 / 16 : node.ratio === "square" ? 1 : 16 / 9;
  const mediaAspect = aspect && Number.isFinite(aspect) && aspect > 0.05 ? aspect : fallbackAspect;
  // @ 引用序列（媒体部分进参考行，带编号角标，与提示词 @标签一一对应）
  const mentionRefs = buildMentionRefs(node, props.allNodes, props.edges);
  const mediaRefs = mentionRefs.filter((r) => r.kind === "image" || r.kind === "video" || r.kind === "audio");
  const upstreamCount = props.edges.filter((e) => e.to === node.id).length;
  const firstRefNode = props.allNodes.find((n) => n.id === node.refFirst && n.url);
  const lastRefNode = props.allNodes.find((n) => n.id === node.refLast && n.url);
  const hasError = node.status === "error" && Boolean(node.error);

  const toolBtn = "flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700";
  const iconToolBtn = "flex shrink-0 items-center justify-center whitespace-nowrap rounded-full p-1.5 text-zinc-200 hover:bg-zinc-700";
  const frameRing = props.selected ? "ring-2 ring-[#3b82f6]" : "ring-1 ring-zinc-800";
  const boxRing = props.selected ? "border-[#3b82f6]" : "border-zinc-800";

  const errorBadge = hasError ? (
    <span className="absolute bottom-1.5 left-1.5 z-10 max-w-[85%] truncate rounded bg-red-950/85 px-1.5 py-0.5 text-[10px] text-red-200" title={node.error}>
      生成失败，点击节点查看
    </span>
  ) : null;

  const sourceLine = node.sourceLabel ? (
    <p className="mb-2 flex items-center gap-1 text-[11px] leading-relaxed text-zinc-500" title={node.sourceUrl ?? node.sourceLabel}>
      <span className="min-w-0 truncate">素材来源：{node.sourceLabel}</span>
      {node.sourceUrl && (
        <>
          <span aria-hidden="true">·</span>
          <a
            href={node.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="shrink-0 text-zinc-300 underline decoration-zinc-600 underline-offset-2 hover:text-white"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            来源页面
          </a>
        </>
      )}
    </p>
  ) : null;

  // 失败提示按错误类型给下一步：参考图/解码类错误改提示词没用，明确指向素材；
  // 错误文案本身已带处理指引（含「请」）时不再叠加后缀。
  const errorText = node.error ?? "";
  const errorHint = errorText.includes("请")
    ? ""
    : /参考图|解码|decoded/i.test(errorText)
      ? "（参考图有问题：请重新生成或更换参考图后再试，不是提示词的问题）"
      : "（可修改提示词后重试）";
  // 失败时间随错误一起展示：修复前留下的旧错误与刚刚的新失败一眼可辨，
  // 不会再把旧错误误当成「修了还失败」。
  const errorTime = node.errorAt
    ? (() => {
        const d = new Date(node.errorAt);
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      })()
    : "";
  const errorBlock = hasError ? (
    <p className="mt-2 rounded-lg bg-red-950/60 px-2.5 py-2 text-xs leading-relaxed text-red-300">
      生成失败{errorTime ? `（${errorTime}）` : ""}：{errorText}{errorHint}
    </p>
  ) : null;

  return (
    <div
      ref={rootRef}
      data-node-id={node.id}
      onPointerDown={(e) => props.onPointerDown(e, node)}
      className={`absolute transition-opacity ${props.dimmed ? "opacity-40" : ""}`}
      style={{ left: node.x, top: node.y, width: node.w, zIndex: expanded ? 40 : props.selected ? 20 : undefined }}
    >
      {/* 标题行：常态小字标题；展开后可直接改名 */}
      <div className="flex h-6 cursor-grab items-center gap-1.5 px-0.5 active:cursor-grabbing">
        <Icon size={13} className="shrink-0 text-zinc-500" />
        {expanded ? (
          <input
            aria-label="节点名称"
            {...FIELDS.saveCanvas.canvas.nodes.title}
            value={node.title}
            onChange={(e) => props.onUpdate({ title: e.target.value })}
            className="min-w-0 flex-1 bg-transparent text-xs font-medium text-zinc-100 outline-none"
          />
        ) : (
          <span className="min-w-0 flex-1 truncate text-xs text-zinc-400">{node.title}</span>
        )}
        {hasError && !expanded && (
          <span className="shrink-0 rounded bg-red-950/80 px-1.5 py-0.5 text-[10px] text-red-300">失败</span>
        )}
      </div>

      {/* ===== 常态内容：只有缩略图 / 内容摘要 ===== */}
      {node.type === "image" && (
        <div className={`relative overflow-hidden rounded-xl bg-[#141415] ${frameRing}`} style={{ aspectRatio: String(mediaAspect) }}>
          {node.url ? (
            <>
              <img
                src={node.url}
                alt={node.title}
                className="h-full w-full object-cover"
                draggable={false}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth && img.naturalHeight) setAspect(img.naturalWidth / img.naturalHeight);
                }}
              />
              {node.overlay && (
                <span className="absolute bottom-2 left-0 right-0 text-center text-lg font-bold text-white [text-shadow:0_1px_6px_rgba(0,0,0,0.9)]">
                  {node.overlay}
                </span>
              )}
            </>
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <ImageIcon size={30} className="text-zinc-700" />
            </div>
          )}
          {isGenerating && <GeneratingOverlay label="生成图片中…" />}
          {errorBadge}
        </div>
      )}

      {node.type === "video" && (
        <div className={`relative overflow-hidden rounded-xl bg-[#141415] ${frameRing}`} style={{ aspectRatio: String(mediaAspect) }}>
          {node.url ? (
            <>
              {node.posterUrl && !expanded ? (
                // 常态优先渲染服务端海报帧（静态图，必出画面）；展开后换成
                // 真正的 <video> 播放器（带 controls 与 poster）。
                <img
                  src={node.posterUrl}
                  alt={node.title}
                  draggable={false}
                  className="h-full w-full object-cover"
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth && img.naturalHeight) setAspect(img.naturalWidth / img.naturalHeight);
                  }}
                />
              ) : (
                <VideoFrame node={node} expanded={expanded} onAspect={setAspect} />
              )}
              {!expanded && !isGenerating && (
                <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
                  <span className="flex h-11 w-11 items-center justify-center rounded-full bg-black/55 text-white">
                    <Play size={18} className="ml-0.5" />
                  </span>
                </span>
              )}
              {!expanded && node.duration ? (
                <span className="absolute bottom-1.5 right-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-zinc-100">
                  {(node.clips?.length ?? 0) >= 2 ? `共 ${node.duration} 秒` : `${node.duration} 秒`}
                </span>
              ) : null}
            </>
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1.5">
              <Video size={30} className="text-zinc-700" />
              {/* 待生成必须明示：只有摄像机图标的黑底占位曾被误读成
                  「视频不见了」。生成中/失败另有覆盖层与角标。 */}
              {!isGenerating && !hasError && (
                <span className="rounded bg-zinc-800/90 px-1.5 py-0.5 text-[10px] text-zinc-300">待生成</span>
              )}
            </div>
          )}
          {isGenerating && <GeneratingOverlay label={(node.clips?.length ?? 0) >= 2 ? "合成中，服务端拼接转码…" : "生成视频中，约需几分钟…"} />}
          {errorBadge}
        </div>
      )}

      {node.type === "text" && (
        <div className={`rounded-xl border bg-[#1e1e20] p-3 ${boxRing}`}>
          {node.text ? (
            <p className="line-clamp-6 whitespace-pre-wrap text-sm leading-relaxed text-zinc-200">{node.text}</p>
          ) : (
            <p className="text-sm text-zinc-600">空文本节点，点击展开编辑</p>
          )}
        </div>
      )}

      {node.type === "audio" && <AudioSummary node={node} selected={props.selected} />}

      {node.type === "config" && (
        <div className={`rounded-xl border bg-[#1e1e20] p-3 ${boxRing}`}>
          <p className="flex items-center gap-1.5 text-sm text-zinc-200">
            <Settings2 size={14} className="shrink-0 text-zinc-400" />
            {node.genMode === "text" ? "批量文本" : "批量生图"} · {node.count ?? 2} 个 · 上游 {upstreamCount} 个
          </p>
          {node.prompt ? (
            <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-zinc-500">{node.prompt}</p>
          ) : (
            <p className="mt-1 text-xs text-zinc-600">点击展开配置提示词与批量生成</p>
          )}
          {node.genInfo && <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-zinc-500">{node.genInfo}</p>}
        </div>
      )}

      {hasError && !expanded && node.type !== "image" && node.type !== "video" && (
        <p className="mt-1.5 truncate text-[11px] text-red-300" title={node.error}>生成失败，点击节点查看详情</p>
      )}

      {/* 左右连接点（+ 号圆点），与连线锚点同高 */}
      <span aria-hidden="true" className="absolute -left-2.5 top-[50px] z-10 flex h-5 w-5 items-center justify-center rounded-full border-2 border-[#0a0a0b] bg-[#3a3a3c] text-zinc-200">
        <Plus size={12} strokeWidth={3} />
      </span>
      <Port onPointerDown={(e) => props.onPortPointerDown(e, node)} />
      {props.selected && (
        <button
          type="button"
          data-port
          aria-label="拖拽调整节点宽度"
          title="拖拽缩放节点"
          onPointerDown={(e) => props.onResizePointerDown(e, node)}
          className="absolute -bottom-1.5 -right-1.5 z-10 h-4 min-h-0 w-4 cursor-nwse-resize rounded-full border-2 border-[#0a0a0b] bg-zinc-500 hover:bg-zinc-300"
        />
      )}

      {/* ===== 选中浮层：上方工具条 ===== */}
      {expanded && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className={`absolute left-1/2 z-40 flex items-center gap-0.5 rounded-full border border-zinc-700/70 bg-[#262628]/95 px-1.5 py-1 shadow-2xl ${adj.above ? "top-full mt-3" : "bottom-full mb-2.5"}`}
          style={{ transform: `translateX(calc(-50% + ${adj.shift}px))` }}
        >
          {node.type === "image" && node.url && (
            <CropControls node={node} onCropToNew={props.onCropToNew} onMultiAngle={props.onMultiAngle} />
          )}
          {(node.type === "image" || node.type === "video" || node.type === "config") && (
            <CameraControls node={node} onUpdate={props.onUpdate} />
          )}
          {node.type === "video" && node.url && (
            <button type="button" onClick={props.onExtractFrame} className={toolBtn} title="抽取视频当前画面生成图片节点并连线">
              <ImageIcon size={13} /> 截取帧
            </button>
          )}
          {(node.type === "image" || node.type === "video" || node.type === "audio") && node.url && (
            <button
              type="button"
              aria-label="下载素材"
              title="下载素材"
              className={iconToolBtn}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); void downloadMediaFile(node); }}
            >
              <Download size={14} />
            </button>
          )}
          <button type="button" onClick={props.onDuplicate} aria-label="复制节点" title="复制节点" className={iconToolBtn}>
            <Copy size={14} />
          </button>
          <button type="button" onClick={props.onDelete} aria-label="删除节点" title="删除节点" className={`${iconToolBtn} text-red-300 hover:text-red-200`}>
            <Trash2 size={14} />
          </button>
        </div>
      )}

      {/* ===== 选中浮层：下方生成面板 ===== */}
      {expanded && (
        <div
          ref={panelRef}
          onPointerDown={(e) => e.stopPropagation()}
          className={`absolute left-1/2 z-40 rounded-3xl border border-zinc-700/70 bg-[#1e1e20] p-3.5 shadow-2xl ${adj.above ? "bottom-full mb-2.5" : "top-full mt-3"}`}
          style={{ transform: `translateX(calc(-50% + ${adj.shift}px))`, width: panelW }}
        >
          {node.type === "image" && (
            <>
              <RefThumbRow refs={mediaRefs} onAddReference={props.onAddReference} onRemoveRef={props.onRemoveRef} />
              {sourceLine}
              <MentionPromptInput
                value={node.prompt ?? ""}
                onChange={(v) => props.onUpdate({ prompt: v })}
                target={node}
                allNodes={props.allNodes}
                edges={props.edges}
                ariaLabel="生图提示词"
                placeholder="使用 @ 快速调用参考内容，例如：@图片1 的人物换一个场景…"
                rows={3}
              />
              <div className="mt-2.5 flex items-center gap-2">
                <select
                  aria-label="图片比例"
                  value={node.ratio ?? "landscape"}
                  onChange={(e) => props.onUpdate({ ratio: e.target.value as CanvasNode["ratio"] })}
                  className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none"
                >
                  <option value="landscape">横版 16:9</option>
                  <option value="portrait">竖版 9:16</option>
                  <option value="square">方形 1:1</option>
                </select>
                <button type="button" onClick={props.onUpload} className="rounded-lg bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700">
                  上传替换
                </button>
                <div className="flex-1" />
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={props.onGenerateImage}
                  className="flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50"
                >
                  {isGenerating ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />}
                  生成 <span className="font-mono text-zinc-500">✦10</span>
                </button>
              </div>
              {node.genInfo && (
                <p className="mt-2 rounded-lg bg-[#141415] px-2.5 py-2 text-[11px] leading-relaxed text-zinc-400">最近一次生成记录：{node.genInfo}</p>
              )}
              {errorBlock}
            </>
          )}

          {node.type === "video" && (
            <>
              <RefThumbRow refs={mediaRefs} onAddReference={props.onAddReference} onRemoveRef={props.onRemoveRef} />
              {sourceLine}
              <MentionPromptInput
                value={node.prompt ?? ""}
                onChange={(v) => props.onUpdate({ prompt: v })}
                target={node}
                allNodes={props.allNodes}
                edges={props.edges}
                ariaLabel="视频提示词"
                placeholder="使用 @ 快速调用参考内容，例如：@图片1 的人物，模仿 @视频1 的动作，音色参考 @音频1"
                rows={3}
              />
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <select
                  aria-label="运镜方式"
                  value={node.camera || "无"}
                  onChange={(e) => props.onUpdate({ camera: e.target.value })}
                  className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none"
                >
                  {CAMERAS.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                {(node.clips?.length ?? 0) >= 2 ? (
                  <span className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300">
                    由 {node.clips?.length} 段合成{node.duration ? ` · 总时长约 ${node.duration} 秒` : ""}
                  </span>
                ) : (
                  <span className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-400" title="视频生成服务固定输出约 10 秒">
                    约 10 秒
                  </span>
                )}
                {(node.clips?.length ?? 0) >= 2 && node.status === "error" && (
                  <button type="button" onClick={props.onRetryMerge} className="rounded-lg bg-[#f5c518] px-2.5 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-[#ffd83d]">
                    重新合成
                  </button>
                )}
                <select aria-label="视频清晰度（提示词约束）" title="原生视频生成无清晰度参数，此选择作为提示词约束传入" value={node.resolution ?? "1080p"} onChange={(e) => props.onUpdate({ resolution: e.target.value })} className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none">
                  {["480p", "720p", "1080p", "2K", "4K"].map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
                <select aria-label="首帧参考图" value={node.refFirst ?? ""} onChange={(e) => props.onUpdate({ refFirst: e.target.value || undefined })} className="max-w-[130px] rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none">
                  <option value="">首帧：无</option>
                  {props.allNodes.filter((n) => n.type === "image" && n.url).map((n) => (
                    <option key={n.id} value={n.id}>首帧：{n.title}</option>
                  ))}
                </select>
                <select aria-label="尾帧参考图" value={node.refLast ?? ""} onChange={(e) => props.onUpdate({ refLast: e.target.value || undefined })} className="max-w-[130px] rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none">
                  <option value="">尾帧：无</option>
                  {props.allNodes.filter((n) => n.type === "image" && n.url).map((n) => (
                    <option key={n.id} value={n.id}>尾帧：{n.title}</option>
                  ))}
                </select>
                <button type="button" onClick={props.onUpload} className="rounded-lg bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700">
                  上传视频
                </button>
                <div className="flex-1" />
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={props.onGenerateVideo}
                  className="flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50"
                >
                  {isGenerating ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
                  生成 <span className="font-mono text-zinc-500">✦60</span>
                </button>
              </div>
              <div className="mt-2 space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] leading-relaxed text-zinc-400">
                  {firstRefNode ? (
                    <span className="flex items-center gap-1.5 rounded-full bg-zinc-800 py-0.5 pl-0.5 pr-2">
                      <img src={firstRefNode.url} alt="" className="h-5 w-8 rounded-full object-cover" />
                      首帧参考：《{firstRefNode.title}》（选定），生成时作为首帧参考图真实传入
                    </span>
                  ) : (
                    <span className="rounded-full bg-zinc-800 px-2 py-1">首帧参考：无（连入的图片只作参考图，需要首帧时在上方下拉里手动选）</span>
                  )}
                  {lastRefNode && (
                    <span className="flex items-center gap-1.5 rounded-full bg-zinc-800 py-0.5 pl-0.5 pr-2">
                      <img src={lastRefNode.url} alt="" className="h-5 w-8 rounded-full object-cover" />
                      尾帧参考：《{lastRefNode.title}》，原生生成无尾帧参数，作为第二张参考图传入并要求结尾过渡到该画面
                    </span>
                  )}
                  <span className="rounded-full bg-zinc-800 px-2 py-1">清晰度 {node.resolution ?? "1080p"}：提示词约束（原生生成无此参数）</span>
                </div>
                {node.genInfo && (
                  <p className="rounded-lg bg-[#141415] px-2.5 py-2 text-[11px] leading-relaxed text-zinc-400">
                    最近一次生成记录：{node.genInfo}
                  </p>
                )}
              </div>
              {errorBlock}
            </>
          )}

          {node.type === "text" && (
            <>
              <textarea
                aria-label="文本内容"
                {...FIELDS.saveCanvas.canvas.nodes.text}
                value={node.text ?? ""}
                onChange={(e) => props.onUpdate({ text: e.target.value })}
                placeholder="写剧本、人物设定、分镜描述或对白…连线到图片/视频节点可作参考"
                rows={6}
                className="w-full resize-y rounded-xl bg-[#141415] px-3 py-2.5 text-sm leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-600"
              />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {([
                  ["expand", "AI 扩写"],
                  ["storyboard", "生成分镜"],
                  ["polish", "润色文案"],
                ] as const).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={props.generating}
                    onClick={() => props.onAiText(mode)}
                    className="flex items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                  >
                    <Sparkles size={12} className="text-[#f5c518]" /> {label} <span className="font-mono text-zinc-500">✦2</span>
                  </button>
                ))}
              </div>
              {errorBlock}
            </>
          )}

          {node.type === "audio" && (
            <>
              {node.url && <audio src={node.url} controls className="mb-2 w-full" aria-label={node.title} />}
              <textarea
                aria-label="音频说明"
                {...FIELDS.saveCanvas.canvas.nodes.text}
                value={node.text ?? ""}
                onChange={(e) => props.onUpdate({ text: e.target.value })}
                placeholder="对白 / 旁白 / BGM 说明…"
                rows={2}
                className="w-full resize-none rounded-xl bg-[#141415] px-3 py-2.5 text-sm leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-600"
              />
              <button type="button" onClick={props.onUpload} className="mt-2 rounded-lg bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700">
                上传音频
              </button>
              {errorBlock}
            </>
          )}

          {node.type === "config" && (
            <ConfigBody node={node} allNodes={props.allNodes} edges={props.edges} onUpdate={props.onUpdate} onBatchGenerate={props.onBatchGenerate} generating={props.generating} />
          )}
        </div>
      )}
    </div>
  );
}

/* 生成面板顶部的参考素材行：引用序列中的媒体素材，带 @编号角标（与提示词 @标签一一对应）；
   × 移除素材（断开连线）并同步清掉提示词里的对应 @标签；+ 上传新图片作参考节点并连线 */
function RefThumbRow(props: { refs: MentionRef[]; onAddReference: () => void; onRemoveRef: (refNodeId: string, label: string) => void }) {
  return (
    <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
      <span className="shrink-0 text-[11px] text-zinc-500">参考</span>
      {props.refs.map((r) => (
        <span key={r.node.id} className="group/ref relative block h-9 w-9 shrink-0" title={`@${r.label}《${r.node.title}》`}>
          {r.kind === "image" && r.node.url
            ? <img src={r.node.url} alt={r.node.title} className="h-9 w-9 rounded-lg object-cover" />
            : r.kind === "video" && r.node.url
              ? <video src={r.node.url} muted playsInline preload="metadata" className="h-9 w-9 rounded-lg bg-black object-cover" />
              : (
                <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-zinc-800 text-zinc-400">
                  <Music size={14} />
                </span>
              )}
          <span className="absolute bottom-0 left-0 rounded-br-lg rounded-tl-lg bg-black/70 px-1 text-[9px] leading-3.5 text-sky-200">
            {r.label}
          </span>
          <button
            type="button"
            aria-label={`移除参考 @${r.label}《${r.node.title}》`}
            title={`移除参考 @${r.label}（同步清掉提示词里的 @${r.label}）`}
            onClick={() => props.onRemoveRef(r.node.id, r.label)}
            className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-zinc-700 text-zinc-200 opacity-80 shadow hover:bg-red-800 hover:text-white group-hover/ref:opacity-100"
          >
            <X size={10} />
          </button>
        </span>
      ))}
      <button
        type="button"
        onClick={props.onAddReference}
        aria-label="添加参考图"
        title="上传一张图片，生成参考节点并连线到此节点"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300 hover:bg-zinc-700 hover:text-white"
      >
        <Plus size={16} />
      </button>
      {props.refs.length === 0 && <span className="text-[11px] text-zinc-600">暂无参考素材，可上传或把素材节点连线进来；连线后在提示词里输入 @ 即可引用</span>}
    </div>
  );
}

/* 音频节点常态摘要：播放/暂停 + 说明摘要，不常驻编辑区 */
function AudioSummary({ node, selected }: { node: CanvasNode; selected: boolean }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  useEffect(() => { setPlaying(false); }, [node.url]);
  return (
    <div className={`flex items-center gap-3 rounded-xl border bg-[#1e1e20] p-3 ${selected ? "border-[#3b82f6]" : "border-zinc-800"}`}>
      {node.url && <audio ref={audioRef} src={node.url} preload="metadata" onEnded={() => setPlaying(false)} className="hidden" />}
      <button
        type="button"
        disabled={!node.url}
        aria-label={playing ? `暂停 ${node.title}` : `播放 ${node.title}`}
        onClick={() => {
          const a = audioRef.current;
          if (!a) return;
          if (playing) { a.pause(); setPlaying(false); }
          else { void a.play().then(() => setPlaying(true)).catch(() => setPlaying(false)); }
        }}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-zinc-900 hover:bg-zinc-200 disabled:opacity-40"
      >
        {playing ? <Pause size={15} /> : <Play size={15} className="ml-0.5" />}
      </button>
      <span className="min-w-0">
        <span className="flex items-center gap-1.5 text-sm text-zinc-200">
          <Music size={14} className="shrink-0 text-zinc-400" />
          {node.url ? "音频素材" : "暂无音频"}
        </span>
        <span className="mt-0.5 block truncate text-xs text-zinc-500">
          {node.text ? node.text : node.url ? "点击节点展开编辑说明" : "点击节点展开后上传音频"}
        </span>
      </span>
    </div>
  );
}

function CameraControls({ node, onUpdate }: { node: CanvasNode; onUpdate: (patch: Partial<CanvasNode>) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useOutsideClose<HTMLDivElement>(open, () => setOpen(false));
  const sel = "rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none";
  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-label="摄像机控制"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-xs ${node.cameraOn ? "bg-[#f5c518] font-semibold text-zinc-900" : "text-zinc-200 hover:bg-zinc-700"}`}
      >
        <Video size={12} /> 摄像机{node.cameraOn ? ` · ${node.focal ?? "35mm"} ${node.aperture ?? "f/2.8"}` : ""}
      </button>
      {open && (
        <div className="absolute left-1/2 top-full z-50 mt-2 grid w-72 -translate-x-1/2 grid-cols-2 gap-1.5 rounded-2xl border border-zinc-700 bg-[#262628] p-2.5 shadow-2xl">
          <label className="col-span-2 flex items-center gap-2 text-xs text-zinc-300">
            <input type="checkbox" checked={Boolean(node.cameraOn)} onChange={(e) => onUpdate({ cameraOn: e.target.checked })} className="h-4 w-4 accent-[#f5c518]" />
            把摄像机参数写入生成提示词
          </label>
          <select aria-label="相机" value={node.cameraBody ?? CAMERA_BODIES[0]} onChange={(e) => onUpdate({ cameraBody: e.target.value })} className={sel}>
            {CAMERA_BODIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select aria-label="镜头" value={node.lens ?? LENSES[0]} onChange={(e) => onUpdate({ lens: e.target.value })} className={sel}>
            {LENSES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select aria-label="焦距" value={node.focal ?? "35mm"} onChange={(e) => onUpdate({ focal: e.target.value })} className={sel}>
            {FOCALS.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select aria-label="光圈" value={node.aperture ?? "f/2.8"} onChange={(e) => onUpdate({ aperture: e.target.value })} className={sel}>
            {APERTURES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}

function CropControls({ node, onCropToNew, onMultiAngle }: { node: CanvasNode; onCropToNew: (items: { dataUrl: string; suffix: string }[]) => void; onMultiAngle: () => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useOutsideClose<HTMLDivElement>(open, () => setOpen(false));
  const [inset, setInset] = useState(15);
  const crop = async () => {
    if (!node.url) return;
    const img = await loadImageElement(node.url, node.title);
    const mx = (img.naturalWidth * inset) / 100;
    const my = (img.naturalHeight * inset) / 100;
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth - mx * 2));
    c.height = Math.max(1, Math.round(img.naturalHeight - my * 2));
    const g = c.getContext("2d");
    if (!g) return;
    g.drawImage(img, mx, my, c.width, c.height, 0, 0, c.width, c.height);
    onCropToNew([{ dataUrl: c.toDataURL("image/png"), suffix: "裁剪" }]);
    setOpen(false);
  };
  const loadImg = async () => loadImageElement(node.url ?? "", node.title);
  const splitGrid = async () => {
    const img = await loadImg();
    const hw = Math.floor(img.naturalWidth / 2);
    const hh = Math.floor(img.naturalHeight / 2);
    const names = ["左上", "右上", "左下", "右下"];
    const items: { dataUrl: string; suffix: string }[] = [];
    for (let i = 0; i < 4; i++) {
      const c = document.createElement("canvas");
      c.width = hw; c.height = hh;
      const g = c.getContext("2d");
      if (!g) continue;
      g.drawImage(img, (i % 2) * hw, Math.floor(i / 2) * hh, hw, hh, 0, 0, hw, hh);
      items.push({ dataUrl: c.toDataURL("image/png"), suffix: `切分${names[i]}` });
    }
    if (items.length) onCropToNew(items);
  };
  const upscale = async () => {
    const img = await loadImg();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth * 2;
    c.height = img.naturalHeight * 2;
    const g = c.getContext("2d");
    if (!g) return;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, c.width, c.height);
    onCropToNew([{ dataUrl: c.toDataURL("image/png"), suffix: "放大2倍" }]);
  };
  const toolBtn = "flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700";
  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center gap-0.5">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label="裁剪图片" className={toolBtn}>裁剪</button>
      <button type="button" onClick={() => void splitGrid()} aria-label="切分四宫格" className={toolBtn}>切分</button>
      <button type="button" onClick={() => void upscale()} title="像素插值放大到 2 倍尺寸，非 AI 超分" aria-label="放大 2 倍（插值）" className={toolBtn}>放大2倍</button>
      <button type="button" onClick={onMultiAngle} title="生成正面/侧面/背面/四分之三共 4 张" aria-label="多角度生成 4 张" className={toolBtn}>多角度</button>
      {open && (
        <div className="absolute left-0 top-full z-50 mt-2 flex w-80 items-center gap-2 rounded-2xl border border-zinc-700 bg-[#262628] p-2.5 shadow-2xl">
          <label className="shrink-0 text-xs text-zinc-400" htmlFor={`crop-${node.id}`}>四边裁掉 {inset}%</label>
          <input id={`crop-${node.id}`} type="range" min={0} max={40} value={inset} onChange={(e) => setInset(Number(e.target.value))} className="min-w-0 flex-1 accent-zinc-300" />
          <button type="button" onClick={() => void crop()} className="shrink-0 rounded-full bg-white px-3 py-1 text-xs font-semibold text-zinc-900">生成裁剪节点</button>
        </div>
      )}
    </div>
  );
}

function ConfigBody(props: {
  node: CanvasNode;
  allNodes: CanvasNode[];
  edges: CanvasEdge[];
  generating: boolean;
  onUpdate: (patch: Partial<CanvasNode>) => void;
  onBatchGenerate: () => void;
}) {
  const { node } = props;
  const upstream = props.edges.filter((e) => e.to === node.id)
    .map((e) => props.allNodes.find((n) => n.id === e.from))
    .filter((n): n is CanvasNode => Boolean(n));
  const sel = "rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none";
  return (
    <div>
      <p className="text-xs leading-relaxed text-zinc-500">
        汇总上游文本与图片（图片经视觉分析并入提示词），统一配置后批量生成，结果自动建节点并连线。
        {upstream.length ? ` 当前上游：${upstream.map((n) => `《${n.title}》`).join("、")}` : " 暂无上游，可直接写下方提示词。"}
      </p>
      {node.genInfo && (
        <p className="mt-2 rounded-lg bg-[#141415] px-2.5 py-2 text-[11px] leading-relaxed text-zinc-400">最近一次生成记录：{node.genInfo}</p>
      )}
      <textarea
        aria-label="生成配置提示词"
        {...FIELDS.saveCanvas.canvas.nodes.prompt}
        value={node.prompt ?? ""}
        onChange={(e) => props.onUpdate({ prompt: e.target.value })}
        placeholder="补充提示词（会与上游文本合并）…"
        rows={2}
        className="mt-2 w-full resize-none rounded-lg bg-[#141415] px-2.5 py-2 text-sm text-zinc-100 outline-none placeholder:text-zinc-600"
      />
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <select aria-label="生成类型" value={node.genMode ?? "image"} onChange={(e) => props.onUpdate({ genMode: e.target.value as CanvasNode["genMode"] })} className={sel}>
          <option value="image">批量生图</option>
          <option value="text">批量文本</option>
        </select>
        <select aria-label="生成数量" value={node.count ?? 2} onChange={(e) => props.onUpdate({ count: Number(e.target.value) })} className={sel}>
          {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n} 个</option>)}
        </select>
        <select aria-label="结果比例" value={node.ratio ?? "landscape"} onChange={(e) => props.onUpdate({ ratio: e.target.value as CanvasNode["ratio"] })} className={sel}>
          <option value="landscape">横版 16:9</option>
          <option value="portrait">竖版 9:16</option>
          <option value="square">方形 1:1</option>
        </select>
        <div className="flex-1" />
        <button type="button" disabled={props.generating} onClick={props.onBatchGenerate} className="flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50">
          <Wand2 size={13} /> 批量生成
        </button>
      </div>
    </div>
  );
}

function Port({ onPointerDown }: { onPointerDown: (e: React.PointerEvent) => void }) {
  return (
    <button
      type="button"
      data-port
      aria-label="拖拽连线到其他节点"
      title="拖到其他节点上连线，拖到空白处创建下一个节点"
      onPointerDown={onPointerDown}
      className="absolute -right-2.5 top-[50px] z-10 flex h-5 min-h-0 w-5 items-center justify-center rounded-full border-2 border-[#0a0a0b] bg-[#3b82f6] text-white hover:scale-125"
    >
      <Plus size={12} strokeWidth={3} />
    </button>
  );
}

function GeneratingOverlay({ label }: { label: string }) {
  return (
    <div className="generating-pulse absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/60">
      <Loader2 size={22} className="animate-spin text-white" />
      <span className="text-xs text-zinc-200">{label}</span>
    </div>
  );
}

/* ================= 小地图 ================= */
function Minimap({ nodes, onJump }: { nodes: CanvasNode[]; onJump: (node: CanvasNode) => void }) {
  if (!nodes.length) return null;
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const maxX = Math.max(...nodes.map((n) => n.x + n.w));
  const maxY = Math.max(...nodes.map((n) => n.y + 300));
  const scale = Math.min(180 / Math.max(1, maxX - minX), 120 / Math.max(1, maxY - minY));
  return (
    <div className="relative h-[120px] w-[180px] overflow-hidden rounded-xl border border-zinc-800 bg-[#141415]/95" aria-label="画布小地图">
      {nodes.map((n) => (
        <button
          key={n.id}
          type="button"
          aria-label={`定位到 ${n.title}`}
          title={n.title}
          onClick={() => onJump(n)}
          className="absolute rounded-sm bg-zinc-600 hover:bg-[#3b82f6]"
          style={{
            left: (n.x - minX) * scale,
            top: (n.y - minY) * scale,
            width: Math.max(8, n.w * scale),
            height: Math.max(6, 200 * scale),
          }}
        />
      ))}
    </div>
  );
}

/* ================= 浮动面板 ================= */
function SidePanel(props: {
  panel: Exclude<Panel, null>;
  canvas: CanvasData;
  mediaNodes: CanvasNode[];
  usage?: { total: number; items: { id: number; kind: string; label: string; cost: number; createdAt: string }[] };
  selectedNode?: CanvasNode;
  onClose: () => void;
  onLocate: (node: CanvasNode) => void;
  onAddFromAsset: (node: CanvasNode) => void;
  onApplyPreset: (presetId: string) => void;
  onDeletePreset: (presetId: string) => void;
  onUpdateNode: (id: string, patch: Partial<CanvasNode>) => void;
  showNotice: (msg: string) => void;
  balance: { weeklyUsedPercent: number | null; weeklyResetLabel: string | null; additionalLeftLabel: string | null; additionalUsedPercent: number | null; hasSubscription: boolean; updatedAt: string } | null;
  projects: { id: number; name: string; updatedAt: string }[];
  projectId: number;
  onProjectsChanged: () => void;
  onInsertPrompt: (prompt: string) => void;
  onExportProject: () => void;
  onImportProject: () => void;
}) {
  const [query, setQuery] = useState("");
  const [assetFilter, setAssetFilter] = useState<"all" | "image" | "video" | "audio">("all");
  const titles: Record<string, string> = {
    assets: "资产库", layers: "图层编辑",
    toolbox: "工具箱", search: "搜索节点", history: "生成历史", usage: "账号额度与用量",
    prompts: "提示词库", shortcuts: "快捷键", projects: "项目管理",
  };
  const searchResults = props.canvas.nodes.filter(
    (n) => !query || n.title.includes(query) || (n.text ?? "").includes(query) || (n.prompt ?? "").includes(query),
  );
  const assets = props.mediaNodes.filter((n) => assetFilter === "all" || n.type === assetFilter);
  const layerNode = props.selectedNode?.type === "image" && props.selectedNode.url ? props.selectedNode : undefined;

  const exportComposite = async () => {
    if (!layerNode?.url) return;
    try {
      const img = await loadImageElement(layerNode.url, layerNode.title);
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx2d = c.getContext("2d");
      if (!ctx2d) throw new Error("导出失败");
      ctx2d.drawImage(img, 0, 0);
      if (layerNode.overlay) {
        ctx2d.font = `bold ${Math.round(c.width / 18)}px sans-serif`;
        ctx2d.textAlign = "center";
        ctx2d.shadowColor = "rgba(0,0,0,0.9)";
        ctx2d.shadowBlur = 12;
        ctx2d.fillStyle = "#fff";
        ctx2d.fillText(layerNode.overlay, c.width / 2, c.height - c.height / 14);
      }
      const a = document.createElement("a");
      a.href = c.toDataURL("image/png");
      a.download = `${layerNode.title}-图层合成.png`;
      a.click();
      props.showNotice("已导出合成图");
    } catch {
      props.showNotice("导出失败，可直接下载原图");
    }
  };

  return (
    <aside
      data-ui
      data-popover
      aria-label={titles[props.panel]}
      className="absolute bottom-3 left-16 top-3 z-30 flex w-[min(340px,calc(100vw-5rem))] flex-col rounded-2xl border border-zinc-800 bg-[#1e1e20] shadow-2xl sm:left-40"
    >
      <div className="flex items-center justify-between px-4 pb-2 pt-3.5">
        <h2 className="text-sm font-semibold">{titles[props.panel]}</h2>
        <button type="button" aria-label="关闭面板" onClick={props.onClose} className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800">
          <X size={16} />
        </button>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {props.panel === "assets" && (
          <>
            <div className="mb-3 flex gap-1.5">
              {([["all", "全部"], ["image", "图片"], ["video", "视频"], ["audio", "音频"]] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setAssetFilter(key)}
                  className={`rounded-full px-3 py-1 text-xs ${assetFilter === key ? "bg-white font-semibold text-zinc-900" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}
                >
                  {label}
                </button>
              ))}
            </div>
            {assets.length === 0 ? (
              <p className="text-sm leading-relaxed text-zinc-500">还没有资产。生成或上传图片、视频、音频后，会自动汇集到这里，点击即可再次添加到画布。</p>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {assets.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => props.onAddFromAsset(node)}
                    className="group overflow-hidden rounded-xl bg-[#141415] text-left"
                    aria-label={`把资产 ${node.title} 添加到画布`}
                  >
                    <span className="flex aspect-video items-center justify-center overflow-hidden">
                      {node.type === "video" ? (
                        node.posterUrl ? (
                          <img src={node.posterUrl} alt={node.title} className="h-full w-full object-cover" />
                        ) : (
                          <video src={node.url} muted playsInline preload="metadata" className="h-full w-full object-cover" />
                        )
                      ) : node.type === "audio" ? (
                        <Music size={22} className="text-zinc-600" />
                      ) : (
                        <img src={node.url} alt={node.title} className="h-full w-full object-cover" />
                      )}
                    </span>
                    <span className="block truncate px-2 py-1.5 text-xs text-zinc-300 group-hover:text-white">{node.title}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {props.panel === "search" && (
          <>
            <input
              aria-label="搜索节点名称或内容"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="输入节点名称或文本内容"
              autoFocus
              className="mb-3 w-full rounded-lg bg-[#141415] px-3 py-2 text-sm outline-none placeholder:text-zinc-600"
            />
            {searchResults.length === 0 ? (
              <p className="text-sm text-zinc-500">没有匹配的节点</p>
            ) : (
              <ul className="space-y-1">
                {searchResults.map((node) => (
                  <li key={node.id}>
                    <button
                      type="button"
                      onClick={() => props.onLocate(node)}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-200 hover:bg-zinc-800"
                    >
                      <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">{NODE_META[node.type].label}</span>
                      <span className="min-w-0 flex-1 truncate">{node.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {props.panel === "history" && (
          <>
            {(props.usage?.items.length ?? 0) === 0 ? (
              <p className="text-sm leading-relaxed text-zinc-500">还没有生成记录。生图、生视频和 Agent 操作都会记录在这里。</p>
            ) : (
              <ul className="space-y-1">
                {props.usage?.items.map((item) => (
                  <li key={item.id} className="rounded-lg bg-[#141415] px-3 py-2">
                    <p className="truncate text-sm text-zinc-200">{item.label}</p>
                    <p className="mt-0.5 text-xs text-zinc-500">
                      {new Date(item.createdAt).toLocaleString("zh-CN")} · ✦{item.cost}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {props.panel === "usage" && (
          <>
            <BalanceSection balance={props.balance} showNotice={props.showNotice} />
            <div className="mt-3 rounded-xl bg-[#141415] px-4 py-3">
              <p className="text-xs text-zinc-500">本画布估算消耗</p>
              <p className="mt-1 flex items-center gap-1.5 text-2xl font-semibold">
                <Sparkles size={20} className="text-[#f5c518]" />
                <span className="font-mono">{props.usage?.total ?? 0}</span>
              </p>
              <p className="mt-2 text-xs leading-relaxed text-zinc-500">
                生图 ✦10 / 生视频 ✦60 / Agent 与文本 AI ✦2。生成与对话实际消耗你的 Muse 账号额度，此处为本画布的估算累计，实际扣减以账户为准。
              </p>
            </div>
            <ul className="mt-3 space-y-1">
              {props.usage?.items.slice(0, 30).map((item) => (
                <li key={item.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800">
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  <span className="font-mono text-xs text-zinc-500">✦{item.cost}</span>
                </li>
              ))}
            </ul>
          </>
        )}

        {props.panel === "layers" && (
          <>
            {layerNode ? (
              <>
                <p className="mb-3 text-sm leading-relaxed text-zinc-400">
                  正在编辑「{layerNode.title}」的文字图层，叠加在图片底部，可导出合成图。
                </p>
                <img src={layerNode.url} alt={layerNode.title} className="mb-3 aspect-video w-full rounded-xl object-cover" />
                <label className="mb-1 block text-xs text-zinc-500" htmlFor="overlay-text">文字图层</label>
                <input
                  id="overlay-text"
                  value={layerNode.overlay ?? ""}
                  onChange={(e) => props.onUpdateNode(layerNode.id, { overlay: e.target.value })}
                  placeholder="如：普通人也能用上满血版 AI"
                  className="w-full rounded-lg bg-[#141415] px-3 py-2 text-sm outline-none placeholder:text-zinc-600"
                />
                <button
                  type="button"
                  onClick={() => void exportComposite()}
                  className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-full bg-white py-2.5 text-sm font-semibold text-zinc-900 hover:bg-zinc-200"
                >
                  <Download size={15} /> 导出合成图
                </button>
              </>
            ) : (
              <p className="text-sm leading-relaxed text-zinc-500">
                先在画布上选中一个已有图片的图片节点，再打开图层编辑添加文字图层。
              </p>
            )}
          </>
        )}

        {props.panel === "prompts" && <PromptLibrary onInsert={props.onInsertPrompt} showNotice={props.showNotice} />}
        {props.panel === "shortcuts" && <ShortcutsPanel />}
        {props.panel === "projects" && (
          <ProjectsPanel
            projects={props.projects}
            projectId={props.projectId}
            onChanged={props.onProjectsChanged}
            onExport={props.onExportProject}
            onImport={props.onImportProject}
            showNotice={props.showNotice}
          />
        )}
        {props.panel === "toolbox" && (
          <>
            <p className="mb-3 text-sm leading-relaxed text-zinc-400">
              把常用节点组存成工具组复用：在画布上选中节点（Shift 多选）后点顶部「存工具箱」。
            </p>
            {props.canvas.presets.length === 0 ? (
              <p className="text-sm text-zinc-500">工具箱还是空的</p>
            ) : (
              <ul className="space-y-2">
                {props.canvas.presets.map((preset) => (
                  <li key={preset.id} className="rounded-xl bg-[#141415] px-3 py-2.5">
                    <p className="truncate text-sm text-zinc-200">{preset.name}</p>
                    <p className="mt-0.5 text-xs text-zinc-500">{preset.nodes.length} 个节点 · {preset.edges.length} 条连线</p>
                    <div className="mt-2 flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => props.onApplyPreset(preset.id)}
                        className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-zinc-900 hover:bg-zinc-200"
                      >
                        应用到画布
                      </button>
                      <button
                        type="button"
                        onClick={() => props.onDeletePreset(preset.id)}
                        className="rounded-full bg-zinc-800 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-700"
                      >
                        删除
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </aside>
  );
}


function BalanceSection(props: {
  balance: { weeklyUsedPercent: number | null; weeklyResetLabel: string | null; additionalLeftLabel: string | null; additionalUsedPercent: number | null; hasSubscription: boolean; updatedAt: string } | null;
  showNotice: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try {
      const res = await api.refreshBalance({});
      if (!res.ok) throw new Error(res.error ?? "刷新启动失败");
      props.showNotice("正在读取账号额度，约半分钟后自动更新");
      setTimeout(() => { void queryClient.invalidateQueries({ queryKey: ["state"] }); setRefreshing(false); }, 25000);
    } catch (e) {
      setRefreshing(false);
      props.showNotice(e instanceof Error ? e.message : "刷新失败");
    }
  };
  const b = props.balance;
  return (
    <div className="rounded-xl bg-[#141415] px-4 py-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-zinc-500">账号额度{b ? ` · ${new Date(b.updatedAt).toLocaleString("zh-CN")} 更新` : ""}</p>
        <button type="button" onClick={() => void refresh()} disabled={refreshing} className="flex items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50">
          {refreshing ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />} 刷新余额
        </button>
      </div>
      {b ? (
        <>
          <div className="mt-3 space-y-3">
            <div>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-zinc-300">每周额度{b.hasSubscription ? "" : "（免费）"}</span>
                <span className="font-mono font-semibold">{b.weeklyUsedPercent != null ? `剩余 ${100 - b.weeklyUsedPercent}%` : "—"}</span>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-zinc-800" role="progressbar" aria-label="每周额度剩余" aria-valuenow={b.weeklyUsedPercent != null ? 100 - b.weeklyUsedPercent : 0} aria-valuemin={0} aria-valuemax={100}>
                <div className="h-full rounded-full bg-[#f5c518]" style={{ width: `${b.weeklyUsedPercent != null ? 100 - b.weeklyUsedPercent : 0}%` }} />
              </div>
              {b.weeklyResetLabel && <p className="mt-1 text-xs text-zinc-500">{b.weeklyResetLabel}</p>}
            </div>
            <div>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-zinc-300">额外 token 余额</span>
                <span className="font-mono font-semibold">{b.additionalLeftLabel ?? "—"}</span>
              </div>
              {b.additionalUsedPercent != null && (
                <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-zinc-800" role="progressbar" aria-label="额外 token 剩余" aria-valuenow={100 - b.additionalUsedPercent} aria-valuemin={0} aria-valuemax={100}>
                  <div className="h-full rounded-full bg-[#3b82f6]" style={{ width: `${100 - b.additionalUsedPercent}%` }} />
                </div>
              )}
            </div>
          </div>
          <p className="mt-3 rounded-lg bg-zinc-800/70 px-3 py-2 text-sm text-zinc-200">
            账号总余额 = 周额度剩余 {b.weeklyUsedPercent != null ? `${100 - b.weeklyUsedPercent}%` : "—"} + 额外 token {b.additionalLeftLabel ?? "—"}
          </p>
          <p className="mt-2 text-xs leading-relaxed text-zinc-500">
            每周额度平台只给百分比、不公布精确 token 数，所以合计只能这样并列呈现，无法精确折算成一个 token 总数。生成与 Agent 实际消耗账号额度。
          </p>
        </>
      ) : (
        <p className="mt-2 text-sm leading-relaxed text-zinc-400">还没有读取过账号额度，点「刷新余额」读取每周额度与额外 token 剩余。</p>
      )}
    </div>
  );
}

function PromptLibrary({ onInsert, showNotice }: { onInsert: (prompt: string) => void; showNotice: (m: string) => void }) {
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("全部");
  const tags = ["全部", ...Array.from(new Set(PROMPT_LIBRARY.map((x) => x.tag)))];
  const list = PROMPT_LIBRARY.filter((x) => (tag === "全部" || x.tag === tag) && (!q || x.title.includes(q) || x.prompt.toLowerCase().includes(q.toLowerCase())));
  return (
    <>
      <input aria-label="搜索提示词" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索提示词标题或内容" className="mb-2 w-full rounded-lg bg-[#141415] px-3 py-2 text-sm outline-none placeholder:text-zinc-600" />
      <div className="mb-3 flex flex-wrap gap-1.5">
        {tags.map((t) => (
          <button key={t} type="button" onClick={() => setTag(t)} className={`rounded-full px-3 py-1 text-xs ${tag === t ? "bg-white font-semibold text-zinc-900" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}>{t}</button>
        ))}
      </div>
      <ul className="space-y-2">
        {list.map((item) => (
          <li key={item.title} className="rounded-xl bg-[#141415] px-3 py-2.5">
            <p className="text-sm text-zinc-100">{item.title} <span className="ml-1 rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">{item.tag}</span></p>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500">{item.prompt}</p>
            <div className="mt-2 flex gap-1.5">
              <button type="button" onClick={() => onInsert(item.prompt)} className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-zinc-900 hover:bg-zinc-200">填入节点</button>
              <button type="button" onClick={() => { void (async () => { try { await navigator.clipboard.writeText(item.prompt); showNotice("提示词已复制"); } catch { showNotice("复制失败，请长按选中提示词手动复制"); } })(); }} className="rounded-full bg-zinc-800 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-700">复制</button>
            </div>
          </li>
        ))}
        {list.length === 0 && <li className="text-sm text-zinc-500">没有匹配的提示词</li>}
      </ul>
    </>
  );
}

function ShortcutsPanel() {
  const rows: [string, string][] = [
    ["选择模式拖空白", "框选多个节点（实时高亮）"], ["抓手模式 / 空格 + 拖动", "平移画布"],
    ["鼠标中键 + 拖动", "在画布任意位置（节点上也可以）平移画布，任何模式下生效"],
    ["V / H", "切换选择 / 抓手模式"], ["滚轮 / 双指", "缩放画布"], ["右键空白", "新建节点菜单"],
    ["双击空白", "在双击位置弹出新建节点菜单"], ["Ctrl/⌘ + 拖动", "任意模式框选"], ["Shift + 框选", "在已有选择上追加"],
    ["Shift / Ctrl / ⌘ + 点击", "追加/取消选择单个节点"], ["点空白 / Esc", "取消选择"],
    ["Ctrl/⌘ + A", "全选节点"], ["Ctrl/⌘ + C / V", "复制 / 粘贴节点（含连线）"],
    ["粘贴图片/文本", "从系统剪贴板导入画布"], ["Ctrl/⌘ + Z", "撤销"], ["Ctrl/⌘ + Shift + Z / Ctrl + Y", "重做"],
    ["Delete / Backspace", "删除选中节点"], ["Esc", "取消选择并关闭浮层"], ["拖节点右下角", "缩放节点宽度"],
    ["拖节点右侧蓝点", "连线到其他节点"],
  ];
  return (
    <ul className="space-y-1">
      {rows.map(([k, v]) => (
        <li key={k} className="flex items-center justify-between gap-3 rounded-lg bg-[#141415] px-3 py-2 text-sm">
          <span className="font-mono text-xs text-zinc-200">{k}</span>
          <span className="text-right text-zinc-400">{v}</span>
        </li>
      ))}
    </ul>
  );
}

function ProjectsPanel(props: {
  projects: { id: number; name: string; updatedAt: string }[];
  projectId: number;
  onChanged: () => void;
  onExport: () => void;
  onImport: () => void;
  showNotice: (m: string) => void;
}) {
  const act = async (fn: () => Promise<{ ok: boolean; error?: string }>, msg: string) => {
    try {
      const res = await fn();
      if (!res.ok) throw new Error(res.error ?? "操作失败");
      props.onChanged();
      props.showNotice(msg);
    } catch (e) { props.showNotice(e instanceof Error ? e.message : "操作失败"); }
  };
  return (
    <>
      <div className="mb-3 flex flex-wrap gap-1.5">
        <button type="button" onClick={() => void act(() => api.createProject({ name: "未命名项目" }), "已新建项目")} className="flex items-center gap-1 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200"><Plus size={13} /> 新建项目</button>
        <button type="button" onClick={props.onExport} className="flex items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"><Download size={13} /> 导出 JSON</button>
        <button type="button" onClick={props.onImport} className="flex items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"><Upload size={13} /> 导入 JSON</button>
      </div>
      <ul className="space-y-2">
        {props.projects.map((pr) => (
          <li key={pr.id} className={`rounded-xl px-3 py-2.5 ${pr.id === props.projectId ? "bg-zinc-800" : "bg-[#141415]"}`}>
            <p className="truncate text-sm text-zinc-100">{pr.name}{pr.id === props.projectId && <span className="ml-2 rounded bg-[#f5c518] px-1.5 py-0.5 text-[11px] font-semibold text-zinc-900">当前</span>}</p>
            <p className="mt-0.5 text-xs text-zinc-500">更新于 {new Date(pr.updatedAt).toLocaleString("zh-CN")}</p>
            <div className="mt-2 flex gap-1.5">
              {pr.id !== props.projectId && (
                <button type="button" onClick={() => void act(() => api.switchProject({ projectId: pr.id }), `已切换到「${pr.name}」`)} className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-zinc-900 hover:bg-zinc-200">打开</button>
              )}
              <button type="button" onClick={() => void act(() => api.deleteProject({ projectId: pr.id }), "项目已删除")} className="rounded-full bg-zinc-800 px-3 py-1 text-xs text-red-300 hover:bg-zinc-700">删除</button>
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs leading-relaxed text-zinc-500">项目名在顶部直接修改。导出 JSON 可备份或迁移，导入会新建一个项目。</p>
    </>
  );
}

/* ================= 右侧 Agent ================= */
// 聊天内 Markdown 轻量渲染：选题/剧本/分镜等文本成果直接在对话框里完整
// 呈现，需要可读排版（标题/加粗/列表/分段），而不是一整块纯文本。
// 只做安全的行内/块级子集，全部渲染为 React 节点，不用 innerHTML。
function renderInlineRich(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={`${keyPrefix}-${i}`} className="font-semibold text-white">{part.slice(2, -2)}</strong>;
    }
    return <span key={`${keyPrefix}-${i}`}>{part}</span>;
  });
}

function RichChatText({ content }: { content: string }) {
  const lines = content.split("\n");
  const blocks: ReactNode[] = [];
  let listBuf: { ordered: boolean; items: string[] } | null = null;
  const flushList = () => {
    if (!listBuf) return;
    const buf = listBuf;
    listBuf = null;
    const key = `list-${blocks.length}`;
    blocks.push(
      buf.ordered ? (
        <ol key={key} className="list-decimal space-y-0.5 pl-5">
          {buf.items.map((item, i) => <li key={i}>{renderInlineRich(item, `${key}-${i}`)}</li>)}
        </ol>
      ) : (
        <ul key={key} className="list-disc space-y-0.5 pl-5">
          {buf.items.map((item, i) => <li key={i}>{renderInlineRich(item, `${key}-${i}`)}</li>)}
        </ul>
      ),
    );
  };
  lines.forEach((raw, idx) => {
    const line = raw.trimEnd();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flushList();
      const level = (heading[1] ?? "#").length;
      blocks.push(
        <p key={`h-${idx}`} className={level <= 2 ? "pt-1.5 text-[15px] font-semibold text-white" : "pt-1 text-sm font-semibold text-zinc-100"}>
          {renderInlineRich(heading[2] ?? "", `h-${idx}`)}
        </p>,
      );
      return;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushList();
      blocks.push(<hr key={`hr-${idx}`} className="border-zinc-700" />);
      return;
    }
    const ul = line.match(/^\s*[-•*]\s+(.*)$/);
    const ol = line.match(/^\s*\d{1,2}[.、)]\s*(.*)$/);
    if (ul || ol) {
      const ordered = Boolean(ol);
      const item = (ul?.[1] ?? ol?.[1] ?? "").trim();
      if (!listBuf || listBuf.ordered !== ordered) { flushList(); listBuf = { ordered, items: [] }; }
      const buf = listBuf;
      if (buf) buf.items.push(item);
      return;
    }
    flushList();
    if (!line.trim()) {
      blocks.push(<div key={`sp-${idx}`} className="h-1.5" />);
      return;
    }
    blocks.push(<p key={`p-${idx}`}>{renderInlineRich(line.replace(/^>\s?/, ""), `p-${idx}`)}</p>);
  });
  flushList();
  return <div className="space-y-1">{blocks}</div>;
}

function AgentPanel(props: {
  open: boolean;
  onClose: () => void;
  chat: { id: number; role: "user" | "assistant"; content: string; sessionId: string }[];
  nodes: CanvasNode[];
  selectedNode?: CanvasNode;
  onUpload: () => void;
  showNotice: (msg: string) => void;
  skills: { id: string; name: string; desc?: string; content: string }[];
  onSaveSkill: (skill: { id: string; name: string; content: string }) => void;
  onDeleteSkill: (id: string) => void;
  onInsertTextNode: (text: string) => void;
  onPasteImage: (file: File) => void;
  materialCandidates: MaterialCandidate[];
  materialQuery: string;
}) {
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");
  const [pending, setPending] = useState<string[]>([]);
  const [mentionOpen, setMentionOpen] = useState(false);
  // @ 选择器绑定：选中的节点按 id 绑定（同名节点靠 id 区分），发送时随消息
  // 一起给服务端解析；手打的 @《标题》服务端按标题匹配。
  const [mentionBindings, setMentionBindings] = useState<{ id: string; title: string }[]>([]);
  const [mentionFilter, setMentionFilter] = useState("");
  const mentionStartRef = useRef<number | null>(null);
  const [sessionId, setSessionId] = useState("default");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [skillOpen, setSkillOpen] = useState(false);
  const [activeSkillIds, setActiveSkillIds] = useState<string[]>([]);
  const [autoGenerate, setAutoGenerate] = useState(true);
  const [width, setWidth] = useState(380);
  const [skillDetailId, setSkillDetailId] = useState<string | null>(null);
  const [pickedMaterials, setPickedMaterials] = useState<string[]>([]);
  const [materialsOpen, setMaterialsOpen] = useState(true);
  const candidateKey = props.materialCandidates.map((c) => c.id).join(",");
  useEffect(() => { setPickedMaterials([]); setMaterialsOpen(true); }, [candidateKey]);
  const [skillDraft, setSkillDraft] = useState<{ name: string; content: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 面板内浮层（Skill 选择 / 历史会话 / @引用列表）统一行为：点浮层外关闭、Esc 关闭
  useEffect(() => {
    if (!skillOpen && !historyOpen && !mentionOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("[data-agent-popover], [data-agent-popover-toggle]")) return;
      setSkillOpen(false);
      setHistoryOpen(false);
      setMentionOpen(false);
      setMentionFilter("");
      mentionStartRef.current = null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSkillOpen(false);
        setHistoryOpen(false);
        setMentionOpen(false);
        setMentionFilter("");
        mentionStartRef.current = null;
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [skillOpen, historyOpen, mentionOpen]);

  const sessions = useMemo(() => {
    const map = new Map<string, { id: string; title: string; count: number }>();
    for (const m of props.chat) {
      const cur = map.get(m.sessionId);
      if (!cur) map.set(m.sessionId, { id: m.sessionId, title: m.role === "user" ? m.content.slice(0, 28) : "会话", count: 1 });
      else cur.count += 1;
    }
    return Array.from(map.values()).reverse();
  }, [props.chat]);
  const messages = props.chat.filter((m) => m.sessionId === sessionId);
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const contextChars = messages.reduce((sum, m) => sum + m.content.length, 0) + input.length;

  const send = useMutation({
    mutationFn: async (inputArg: string | { message: string; bindings: { id: string; title: string }[] }) => {
      const message = typeof inputArg === "string" ? inputArg : inputArg.message;
      const bindings = typeof inputArg === "string" ? [] : inputArg.bindings;
      const res = await api.agentChat({
        message,
        sessionId,
        skillIds: activeSkillIds,
        selectedNodeId: props.selectedNode?.id,
        autoGenerate,
        mentionBindings: bindings,
      });
      if (!res.ok) throw new Error(res.error ?? "Agent 响应失败");
      return res;
    },
    onMutate: (inputArg) => setPending((p) => [...p, typeof inputArg === "string" ? inputArg : inputArg.message]),
    onSuccess: () => {
      setPending([]);
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e) => {
      setPending([]);
      props.showNotice(e instanceof Error ? e.message : "Agent 响应失败");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!send.isPending) { setElapsed(0); return; }
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [send.isPending]);

  const insertMaterials = useMutation({
    mutationFn: async (candidateIds: string[]) => {
      const res = await api.insertMaterials({ candidateIds, sessionId });
      if (!res.ok) throw new Error(res.error ?? "插入素材失败");
      return res;
    },
    onSuccess: (res) => {
      setPickedMaterials([]);
      props.showNotice(res.inserted ? `已插入 ${res.inserted} 个素材到画布` : "这些素材已在画布上");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e) => props.showNotice(e instanceof Error ? e.message : "插入素材失败"),
  });

  const deleteSession = useMutation({
    mutationFn: (id: string) => api.clearChat({ sessionId: id }),
    onSuccess: (_res, id) => {
      if (id === sessionId) setSessionId(uid("s"));
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages.length, pending.length, send.isPending]);

  const submit = () => {
    const message = input.trim();
    if (!message || send.isPending) return;
    // 只带走输入里还存在的 @ 绑定（用户删掉标记的绑定不发送）
    const bindings = mentionBindings.filter((b) => message.includes(`@《${b.title}》`));
    setInput("");
    setMentionBindings([]);
    setMentionOpen(false);
    setMentionFilter("");
    mentionStartRef.current = null;
    send.mutate({ message, bindings });
  };

  // 从 @ 选择器选中节点：插入 @《标题》标记并按 id 绑定；输入中正在打的
  // @片段会被整段替换，按钮触发时追加到末尾。
  const insertMention = (node: CanvasNode) => {
    setMentionBindings((b) => [...b.filter((x) => x.id !== node.id), { id: node.id, title: node.title }]);
    const token = `@《${node.title}》 `;
    setInput((v) => {
      if (mentionStartRef.current !== null) {
        const start = mentionStartRef.current;
        return v.slice(0, start) + token + v.slice(start + 1 + mentionFilter.length);
      }
      return `${v}${token}`;
    });
    setMentionOpen(false);
    setMentionFilter("");
    mentionStartRef.current = null;
    inputRef.current?.focus();
  };

  const removeMentionBinding = (b: { id: string; title: string }) => {
    setMentionBindings((list) => list.filter((x) => x.id !== b.id));
    setInput((v) => v.replace(`@《${b.title}》 `, "").replace(`@《${b.title}》`, ""));
  };

  const activeBindings = mentionBindings.filter((b) => input.includes(`@《${b.title}》`));
  const mentionCandidates = props.nodes.filter((n) => {
    if (n.type === "group" || n.type === "config") return false;
    if (!mentionFilter.trim()) return true;
    const q = mentionFilter.trim().toLowerCase();
    return n.title.toLowerCase().includes(q) || NODE_META[n.type].label.includes(q);
  });

  const toggleSkill = (id: string) => {
    setActiveSkillIds((list) => {
      if (list.includes(id)) return list.filter((x) => x !== id);
      if (list.length >= 5) { props.showNotice("最多同时激活 5 个 Skill"); return list; }
      return [...list, id];
    });
  };

  return (
    <aside
      data-ui
      aria-label="Agent 面板"
      style={{ width: `min(${width}px, calc(100vw - 1rem))` }}
      className={`${props.open ? "flex" : "hidden"} absolute bottom-2 right-2 top-2 z-30 flex-col rounded-3xl border border-zinc-800 bg-[#171718] shadow-2xl lg:relative lg:bottom-auto lg:right-auto lg:top-auto lg:mb-2 lg:mr-2 lg:flex lg:shrink-0`}
    >
      <div
        role="separator"
        aria-label="拖动调整 Agent 面板宽度"
        className="absolute -left-1 top-0 z-10 hidden h-full w-2 cursor-ew-resize lg:block"
        onPointerDown={(e) => {
          const startX = e.clientX;
          const startW = width;
          const move = (ev: PointerEvent) => setWidth(Math.min(560, Math.max(300, startW + (startX - ev.clientX))));
          const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", up);
        }}
      />
      <div className="flex items-center justify-between px-4 pb-1 pt-3.5">
        <h2 className="min-w-0 truncate text-sm font-medium">
          {messages.length ? (sessions.find((x) => x.id === sessionId)?.title ?? "会话") : "新会话"}
        </h2>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" data-agent-popover-toggle onClick={() => { setHistoryOpen(false); setMentionOpen(false); setSkillOpen((o) => !o); }} aria-expanded={skillOpen} className="rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-700" title="内置 14 个 Skill：core / workflow / script / image / 分镜 / 角色设定 / video / 找素材 等">
            14 Skills{activeSkillIds.length ? ` · 已激活 ${activeSkillIds.length}` : ""}
          </button>
          <button type="button" data-agent-popover-toggle aria-label="历史会话" title="历史会话" onClick={() => { setSkillOpen(false); setMentionOpen(false); setHistoryOpen((o) => !o); }} className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800">
            <History size={16} />
          </button>
          <button
            type="button"
            aria-label="开始新会话"
            title="新会话"
            onClick={() => { setSessionId(uid("s")); setHistoryOpen(false); }}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800"
          >
            <MessageSquarePlus size={16} />
          </button>
          <button type="button" aria-label="关闭 Agent 面板" onClick={props.onClose} className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 lg:hidden">
            <X size={16} />
          </button>
        </div>
      </div>

      {historyOpen && (
        <div data-agent-popover className="mx-3 mb-2 max-h-52 overflow-y-auto rounded-xl border border-zinc-800 bg-[#1e1e20] p-1.5">
          {sessions.length === 0 ? (
            <p className="px-2 py-2 text-sm text-zinc-500">还没有历史会话</p>
          ) : sessions.map((sess) => (
            <div key={sess.id} className={`flex items-center gap-1 rounded-lg px-2 py-1.5 ${sess.id === sessionId ? "bg-zinc-800" : ""}`}>
              <button type="button" onClick={() => { setSessionId(sess.id); setHistoryOpen(false); }} className="min-w-0 flex-1 truncate text-left text-sm text-zinc-200">
                {sess.title} <span className="text-xs text-zinc-500">· {sess.count} 条</span>
              </button>
              <button type="button" aria-label={`删除会话 ${sess.title}`} onClick={() => deleteSession.mutate(sess.id)} className="shrink-0 rounded p-1 text-zinc-500 hover:bg-zinc-700 hover:text-red-300">
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div ref={scrollRef} className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-2">
        {messages.length === 0 && pending.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center pb-10">
            <p className="text-center text-xl font-medium leading-relaxed">探索更多专业创作模式</p>
            <div className="mt-5 flex max-w-[300px] flex-wrap justify-center gap-2">
              {SKILLS.map((skill) => (
                <button
                  key={skill.name}
                  type="button"
                  onClick={() => { setInput(skill.template); inputRef.current?.focus(); }}
                  className="rounded-full bg-zinc-800 px-4 py-2 text-sm text-zinc-100 hover:bg-zinc-700"
                >
                  {skill.name}
                </button>
              ))}
            </div>
            <p className="mt-6 max-w-[280px] text-center text-xs leading-relaxed text-zinc-500">
              直接说需求：选题、剧本、分镜等方案会先在对话里完整给出，确认后生成的图片、视频等资产才落到左边画布并连线；说「帮我找一些 XX 素材放到画布」会检索资产库、项目节点与网络图片，候选点选插入；选中节点会自动作为引用（含上游）
            </p>
          </div>
        ) : (
          <div className="space-y-3 py-2">
            {messages.map((m) => (
              <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex flex-col items-start"}>
                <div
                  className={`${m.role === "assistant" ? "w-full max-w-[96%]" : "max-w-[88%] whitespace-pre-wrap"} rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${
                    m.role === "user" ? "bg-zinc-700 text-white" : "bg-[#262628] text-zinc-100"
                  }`}
                >
                  {m.role === "assistant" ? <RichChatText content={m.content} /> : m.content}
                </div>
                {m.role === "assistant" && (
                  <button type="button" onClick={() => props.onInsertTextNode(m.content)} className="mt-1 rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-700">
                    插入画布为文本节点
                  </button>
                )}
              </div>
            ))}
            {pending.map((m, i) => (
              <div key={`p-${i}`} className="flex justify-end">
                <div className="max-w-[88%] whitespace-pre-wrap rounded-2xl bg-zinc-700 px-3.5 py-2.5 text-sm leading-relaxed text-white">
                  {m}
                </div>
              </div>
            ))}
            {send.isPending && (
              <div className="flex items-center gap-2 px-1 py-1 text-sm text-zinc-400">
                <Loader2 size={15} className="animate-spin" />
                <span>Agent 正在处理…已等待 {elapsed} 秒（生图通常需要 30–90 秒；处理失败会自动在对话里报错，可点「重试上一条」）</span>
              </div>
            )}
            {!send.isPending && lastUser && (
              <button type="button" onClick={() => send.mutate(lastUser.content)} className="flex items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-700">
                <RotateCcw size={12} /> 重试上一条
              </button>
            )}
          </div>
        )}
      </div>

      {props.materialCandidates.length > 0 && (
        <div className="mx-3 mb-2 rounded-2xl border border-zinc-800 bg-[#1e1e20] p-2.5">
          <div className="flex items-center gap-2 px-0.5 pb-2">
            <p className="min-w-0 flex-1 truncate text-xs font-medium text-zinc-200">
              素材候选{props.materialQuery ? `「${props.materialQuery}」` : ""} · {props.materialCandidates.length} 个
            </p>
            <button
              type="button"
              aria-expanded={materialsOpen}
              onClick={() => setMaterialsOpen((o) => !o)}
              className="shrink-0 rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-700"
            >
              {materialsOpen ? "收起" : "展开"}
            </button>
          </div>
          {materialsOpen && (
            <>
              <div className="scroll-thin grid max-h-64 grid-cols-3 gap-2 overflow-y-auto pr-0.5">
                {props.materialCandidates.map((candidate, index) => {
                  const picked = pickedMaterials.includes(candidate.id);
                  const inserted = Boolean(candidate.insertedNodeId);
                  return (
                    <div
                      key={candidate.id}
                      className={`overflow-hidden rounded-xl bg-[#141415] ring-1 ${picked ? "ring-[#f5c518]" : "ring-transparent"}`}
                    >
                      <button
                        type="button"
                        disabled={inserted}
                        aria-pressed={picked}
                        aria-label={`${picked ? "取消选择" : "选择"}素材 ${index + 1} ${candidate.title}`}
                        onClick={() =>
                          setPickedMaterials((list) =>
                            list.includes(candidate.id) ? list.filter((x) => x !== candidate.id) : [...list, candidate.id],
                          )
                        }
                        className="block w-full text-left disabled:cursor-default"
                      >
                        <span className="relative flex aspect-video items-center justify-center overflow-hidden bg-zinc-900">
                          {candidate.kind === "image" && candidate.url ? (
                            <img src={candidate.url} alt={candidate.title} className="h-full w-full object-cover" />
                          ) : candidate.kind === "video" && candidate.url ? (
                            <video src={candidate.url} muted playsInline className="h-full w-full object-cover" />
                          ) : candidate.kind === "audio" ? (
                            <Music size={20} className="text-zinc-600" />
                          ) : (
                            <span className="line-clamp-3 px-2 text-[11px] leading-relaxed text-zinc-400">
                              {candidate.text || candidate.prompt || candidate.title}
                            </span>
                          )}
                          <span className="absolute left-1 top-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-zinc-100">
                            {index + 1} · {{ image: "图片", video: "视频", audio: "音频", text: "文本" }[candidate.kind]}
                          </span>
                          {inserted && (
                            <span className="absolute bottom-1 right-1 rounded bg-[#f5c518] px-1.5 py-0.5 text-[10px] font-semibold text-zinc-900">
                              已在画布
                            </span>
                          )}
                          {picked && !inserted && (
                            <span className="absolute bottom-1 right-1 rounded bg-[#f5c518] px-1.5 py-0.5 text-[10px] font-semibold text-zinc-900">
                              已选
                            </span>
                          )}
                        </span>
                        <span className="block truncate px-2 pt-1.5 text-[11px] text-zinc-200" title={candidate.title}>
                          {candidate.title}
                        </span>
                      </button>
                      <p className="flex items-center gap-1 px-2 pb-1.5 text-[10px] text-zinc-500" title={candidate.sourceLabel}>
                        <span className="min-w-0 truncate">{candidate.sourceLabel}</span>
                        {candidate.sourceUrl && (
                          <>
                            <span aria-hidden="true">·</span>
                            <a
                              href={candidate.sourceUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="shrink-0 text-zinc-300 underline decoration-zinc-600 underline-offset-2 hover:text-white"
                              aria-label={`查看素材 ${index + 1} 来源页面`}
                            >
                              来源
                            </a>
                          </>
                        )}
                      </p>
                    </div>
                  );
                })}
              </div>
              <div className="flex flex-wrap gap-1.5 pt-2">
                <button
                  type="button"
                  disabled={pickedMaterials.length === 0 || insertMaterials.isPending}
                  onClick={() => insertMaterials.mutate(pickedMaterials)}
                  className="rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-40"
                >
                  {insertMaterials.isPending ? "插入中…" : `插入所选（${pickedMaterials.length}）`}
                </button>
                <button
                  type="button"
                  disabled={insertMaterials.isPending}
                  onClick={() => insertMaterials.mutate(props.materialCandidates.map((c) => c.id))}
                  className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
                >
                  全部插入
                </button>
                {props.materialCandidates.length > 3 && (
                  <button
                    type="button"
                    disabled={insertMaterials.isPending}
                    onClick={() => insertMaterials.mutate(props.materialCandidates.slice(0, 3).map((c) => c.id))}
                    className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
                  >
                    前 3 张插入
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      <div className="px-3 pb-3">
        {activeSkillIds.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {props.skills.filter((sk) => activeSkillIds.includes(sk.id)).map((sk) => (
              <button key={sk.id} type="button" onClick={() => toggleSkill(sk.id)} aria-label={`取消 Skill ${sk.name}`} className="rounded-full bg-[#f5c518] px-2.5 py-1 text-xs font-semibold text-zinc-900">
                Skill · {sk.name} ×
              </button>
            ))}
          </div>
        )}
        {props.selectedNode && (
          <p className="mb-2 truncate text-xs text-zinc-500">引用选中节点：《{props.selectedNode.title}》（含其上游节点）</p>
        )}
        {activeBindings.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-zinc-500">已 @ 引用（将连线到新节点作参考）：</span>
            {activeBindings.map((b) => (
              <span key={b.id} className="flex items-center gap-1 rounded-full bg-sky-500/20 px-2 py-0.5 text-[11px] text-sky-200">
                @{b.title}
                <button type="button" aria-label={`移除引用 ${b.title}`} onClick={() => removeMentionBinding(b)} className="rounded-full p-0.5 hover:bg-sky-500/30">
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="relative rounded-2xl border border-zinc-800 bg-[#1e1e20] p-3">
          {mentionOpen && (
            <div data-agent-popover className="scroll-thin absolute bottom-full left-0 mb-2 max-h-56 w-72 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-zinc-800 bg-[#262628] p-1.5 shadow-2xl">
              <p className="px-2 pb-1 pt-1 text-[11px] text-zinc-500">引用画布节点作参考输入：发送后，被 @ 的节点会连线到新建节点</p>
              {mentionCandidates.length === 0 ? (
                <p className="px-2 py-2 text-sm text-zinc-500">{props.nodes.length === 0 ? "画布上还没有节点可引用" : "没有标题匹配的节点"}</p>
              ) : mentionCandidates.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => insertMention(n)}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-zinc-200 hover:bg-zinc-700"
                >
                  {n.url && (n.type === "image" || n.type === "subject" || n.type === "panorama") ? (
                    <img src={n.url} alt="" className="h-9 w-12 shrink-0 rounded object-cover" />
                  ) : n.url && n.type === "video" ? (
                    <video src={n.url} muted playsInline preload="metadata" aria-hidden="true" className="h-9 w-12 shrink-0 rounded object-cover" />
                  ) : (
                    <span className="flex h-9 w-12 shrink-0 items-center justify-center rounded bg-zinc-800 text-[11px] text-zinc-400">{NODE_META[n.type].label}</span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{n.title}</span>
                    <span className="block text-[11px] text-zinc-500">
                      {NODE_META[n.type].label}
                      {(n.type === "image" || n.type === "video" || n.type === "audio") && !n.url ? " · 还没有媒体，引用后无法作参考传入" : ""}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
          {skillOpen && (
            <div data-agent-popover className="scroll-thin absolute bottom-full left-0 mb-2 max-h-[min(600px,72vh)] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-zinc-800 bg-[#262628] p-2 shadow-2xl">
              <p className="px-1 pb-1.5 text-xs text-zinc-500">选择 Skill（最多 5 个，按其创作方式执行）</p>
              {props.skills.map((sk) => (
                <div key={sk.id}>
                <div className="flex items-center gap-1">
                  <button type="button" onClick={() => toggleSkill(sk.id)} aria-pressed={activeSkillIds.includes(sk.id)} aria-label={`Skill ${sk.name}`} className={`min-w-0 flex-1 rounded-lg px-2.5 py-2 text-left hover:bg-zinc-700 ${activeSkillIds.includes(sk.id) ? "bg-zinc-700 text-white" : "text-zinc-200"}`}>
                    <span className="block truncate text-sm">{activeSkillIds.includes(sk.id) ? "✓ " : ""}{sk.name}</span>
                    {sk.desc && <span className="block truncate text-[11px] text-zinc-500">{sk.desc}</span>}
                  </button>
                  <button type="button" aria-label={`查看 Skill ${sk.name} 详情`} aria-expanded={skillDetailId === sk.id} onClick={() => setSkillDetailId(skillDetailId === sk.id ? null : sk.id)} className="shrink-0 rounded p-1.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200">
                    <ChevronDown size={14} className={skillDetailId === sk.id ? "rotate-180" : ""} />
                  </button>
                  {!sk.id.startsWith("builtin-") && (
                    <button type="button" aria-label={`删除 Skill ${sk.name}`} onClick={() => { props.onDeleteSkill(sk.id); setActiveSkillIds((l) => l.filter((x) => x !== sk.id)); }} className="shrink-0 rounded p-1 text-zinc-500 hover:text-red-300">
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                {skillDetailId === sk.id && (
                  <p className="mx-1 mb-1.5 rounded-lg bg-[#141415] px-2.5 py-2 text-xs leading-relaxed text-zinc-400">{sk.content}</p>
                )}
                </div>
              ))}
              {skillDraft ? (
                <div className="mt-2 space-y-1.5 border-t border-zinc-700 pt-2">
                  <input aria-label="Skill 名称" {...FIELDS.saveCanvas.canvas.skills.name} value={skillDraft.name} onChange={(e) => setSkillDraft({ ...skillDraft, name: e.target.value })} placeholder="Skill 名称" className="w-full rounded-lg bg-[#141415] px-2.5 py-2 text-sm outline-none placeholder:text-zinc-600" />
                  <textarea aria-label="Skill 内容" {...FIELDS.saveCanvas.canvas.skills.content} value={skillDraft.content} onChange={(e) => setSkillDraft({ ...skillDraft, content: e.target.value })} placeholder="写这个 Skill 的创作规则、提示词结构与输出格式…" rows={4} className="w-full resize-none rounded-lg bg-[#141415] px-2.5 py-2 text-sm outline-none placeholder:text-zinc-600" />
                  <div className="flex gap-1.5">
                    <button type="button" disabled={!skillDraft.name.trim() || !skillDraft.content.trim()} onClick={() => {
                      const skill = { id: uid("sk"), name: skillDraft.name.trim(), content: skillDraft.content.trim() };
                      props.onSaveSkill(skill);
                      setActiveSkillIds((l) => [...l.slice(-4), skill.id]);
                      setSkillDraft(null);
                      props.showNotice("Skill 已保存并激活");
                    }} className="rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 disabled:opacity-40">保存 Skill</button>
                    <button type="button" onClick={() => setSkillDraft(null)} className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300">取消</button>
                  </div>
                </div>
              ) : (
                <button type="button" onClick={() => setSkillDraft({ name: "", content: "" })} className="mt-1.5 w-full rounded-lg px-2.5 py-2 text-left text-sm text-zinc-300 hover:bg-zinc-700">
                  + 新建我的 Skill
                </button>
              )}
            </div>
          )}
          <textarea
            ref={inputRef}
            aria-label="给 Agent 的需求"
            {...FIELDS.agentChat.message}
            value={input}
            onChange={(e) => {
              const v = e.target.value;
              setInput(v);
              // 输入 @ 即弹出节点选择器：光标前最近的 @ 片段作为过滤词，
              // 片段里出现空格/书名号（已插入完整标记）时关闭。
              const caret = e.target.selectionStart ?? v.length;
              const before = v.slice(0, caret);
              const at = before.lastIndexOf("@");
              if (at >= 0) {
                const seg = before.slice(at + 1);
                if (seg.length <= 16 && !/[\s@《》]/.test(seg)) {
                  mentionStartRef.current = at;
                  setMentionFilter(seg);
                  setMentionOpen(true);
                  return;
                }
              }
              if (mentionOpen) {
                setMentionOpen(false);
                setMentionFilter("");
                mentionStartRef.current = null;
              }
            }}
            onPaste={(e) => {
              const file = Array.from(e.clipboardData.files)[0];
              if (file && file.type.startsWith("image/")) {
                e.preventDefault();
                props.onPasteImage(file);
                props.showNotice("参考图已插入画布");
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                // @ 选择器打开时回车先选中第一个候选，不直接发送
                if (mentionOpen && mentionCandidates.length > 0) {
                  const first = mentionCandidates[0];
                  if (first) { insertMention(first); return; }
                }
                submit();
              }
            }}
            placeholder="输入想法、剧本或上传参考；输入 @ 引用画布节点作参考（如 @《角色三视图》生成打架的视频）；找素材说「帮我找 3 张 XX 图片素材放到画布」"
            rows={3}
            className="w-full resize-none bg-transparent text-sm leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-500"
          />
          <div className="mt-1 flex items-center gap-1">
            <button type="button" aria-label="上传参考素材" title="上传参考" onClick={props.onUpload} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-800">
              <Plus size={17} />
            </button>
            <button
              type="button"
              aria-label="选择 Skill"
              title="选择 Skill"
              data-agent-popover-toggle
              aria-expanded={skillOpen}
              onClick={() => { setHistoryOpen(false); setMentionOpen(false); setSkillOpen((o) => !o); }}
              className={`rounded-lg p-1.5 hover:bg-zinc-800 ${activeSkillIds.length ? "text-[#f5c518]" : "text-zinc-300"}`}
            >
              <SlidersHorizontal size={16} />
            </button>
            <button
              type="button"
              aria-label="引用画布节点"
              title="@ 引用节点"
              data-agent-popover-toggle
              onClick={() => {
                if (props.selectedNode) insertMention(props.selectedNode);
                else if (props.nodes.length) {
                  mentionStartRef.current = null;
                  setMentionFilter("");
                  setMentionOpen((o) => !o);
                } else props.showNotice("画布上还没有节点可引用");
              }}
              className="rounded-lg px-1.5 py-1 text-base text-zinc-300 hover:bg-zinc-800"
            >
              @
            </button>
            <label className="flex cursor-pointer items-center gap-1 text-[11px] text-zinc-400" title="开启后 Agent 建的图片/视频节点会直接生成；关闭则只建节点">
              <input type="checkbox" checked={autoGenerate} onChange={(e) => setAutoGenerate(e.target.checked)} className="h-3.5 w-3.5 accent-[#f5c518]" />
              自动生成
            </label>
            <div className="flex-1" />
            <span className="hidden text-[11px] text-zinc-600 sm:block" title="本会话上下文估算字符数">上下文约 {contextChars} 字</span>
            <span className="text-sm text-zinc-300">Muse</span>
            <button
              type="button"
              aria-label="发送给 Agent"
              disabled={!input.trim() || send.isPending}
              onClick={submit}
              className="ml-1 flex h-8 w-8 items-center justify-center rounded-full bg-zinc-600 text-white hover:bg-zinc-500 disabled:opacity-40"
            >
              {send.isPending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
            </button>
          </div>
        </div>
        <p className="pt-2 text-center text-[11px] text-zinc-600">以上内容由 AI 生成 · 生成消耗账号额度</p>
      </div>
    </aside>
  );
}
