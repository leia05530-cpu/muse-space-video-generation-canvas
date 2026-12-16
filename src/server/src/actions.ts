// 视频生成画布 — server actions.
// 生图: ctx.tool.generate_media; Agent/文本 AI: ctx.inference;
// 生视频: ctx.agent.spawnTask 后台 Agent 生成后经 completeVideoNode 回写。
// 找素材: Agent 检索资产库（其他项目媒体/预设）+ 项目节点 + 公开网络搜图
// （privileged searchWebImages 下载转存到 blobs），候选落 canvas.materialCandidates，
// 点选或对话指令插入为普通节点（网络图带 sourceUrl/sourceLabel 出处标注）。
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq } from "drizzle-orm";
import * as schema from "./schema";
import { privilegedContracts } from "@space/privileged";

export const COSTS = { image: 10, video: 60, agent: 2, aiText: 2 } as const;

// 构建标识：服务端经 getState 返回，客户端内置同一常量比对——不一致说明
// 页面还在用缓存的旧版 bundle，界面会明确提示关闭重开，而不是让用户对着
// 旧错误猜。改动生成链路时同步更新这里与 App.tsx 的 CLIENT_BUILD_STAMP。
export const BUILD_STAMP = "2026-12-09.15";

const nodeSchema = z.object({
  id: z.string().max(64),
  type: z.enum(["text", "image", "video", "audio", "subject", "note", "timeline", "config", "panorama", "director", "group"]),
  x: z.number(),
  y: z.number(),
  w: z.number().min(140).max(900),
  title: z.string().max(120),
  text: z.string().max(20000).optional(),
  prompt: z.string().max(4000).optional(),
  blobKey: z.string().max(300).optional(),
  url: z.string().max(600).optional(),
  // 视频海报帧（缩略图）：服务端从成片抽帧生成的静态图 blob。节点常态
  // 渲染它，不再指望 <video preload="metadata"> 自己画出首帧（多视频/
  // WebView 下经常只剩黑底+播放三角，看着像「视频不见了」，实则文件完好）。
  posterBlobKey: z.string().max(300).optional(),
  posterUrl: z.string().max(600).optional(),
  contentType: z.string().max(120).optional(),
  status: z.enum(["idle", "generating", "error"]).optional(),
  error: z.string().max(500).optional(),
  errorAt: z.number().optional(),
  // 本次生成发起时刻（任务链看门狗用）：generating 超过阈值仍无回调
  // 回报时判定任务丢失，标失败并落对话说明，不让整链静默停滞。
  genStartedAt: z.number().optional(),
  ratio: z.enum(["landscape", "portrait", "square"]).optional(),
  camera: z.string().max(60).optional(),
  duration: z.number().min(1).max(3600).optional(),
  color: z.string().max(30).optional(),
  overlay: z.string().max(200).optional(),
  clips: z.array(z.string().max(64)).max(60).optional(),
  count: z.number().int().min(1).max(8).optional(),
  genMode: z.enum(["image", "text", "video"]).optional(),
  cameraOn: z.boolean().optional(),
  cameraBody: z.string().max(60).optional(),
  lens: z.string().max(60).optional(),
  focal: z.string().max(20).optional(),
  aperture: z.string().max(20).optional(),
  sceneJson: z.string().max(20000).optional(),
  refFirst: z.string().max(64).optional(),
  refLast: z.string().max(64).optional(),
  resolution: z.string().max(20).optional(),
  genInfo: z.string().max(600).optional(),
  sourceUrl: z.string().max(1000).optional(),
  sourceLabel: z.string().max(200).optional(),
});
export type CanvasNode = z.infer<typeof nodeSchema>;

const edgeSchema = z.object({
  id: z.string().max(64),
  from: z.string().max(64),
  to: z.string().max(64),
});
export type CanvasEdge = z.infer<typeof edgeSchema>;

const presetSchema = z.object({
  id: z.string().max(64),
  name: z.string().max(80),
  nodes: z.array(nodeSchema).max(40),
  edges: z.array(edgeSchema).max(80),
});
export type CanvasPreset = z.infer<typeof presetSchema>;

const skillSchema = z.object({
  id: z.string().max(64),
  name: z.string().max(60),
  content: z.string().max(20000),
});
export type CanvasSkill = z.infer<typeof skillSchema>;

const materialCandidateSchema = z.object({
  id: z.string().max(64),
  title: z.string().max(120),
  kind: z.enum(["image", "video", "audio", "text"]),
  source: z.enum(["library", "project", "web"]),
  sourceLabel: z.string().max(200),
  sourceUrl: z.string().max(1000).optional(),
  blobKey: z.string().max(300).optional(),
  url: z.string().max(600).optional(),
  contentType: z.string().max(120).optional(),
  text: z.string().max(20000).optional(),
  prompt: z.string().max(4000).optional(),
  insertedNodeId: z.string().max(64).optional(),
});
export type MaterialCandidate = z.infer<typeof materialCandidateSchema>;

// 长视频项目进度：随画布 JSON 一起持久化。记录脚本/分镜表/资产/各段节点 id
// 与批次信息，Agent 每轮先读它续推，而不是把每条消息当新任务重新规划。
const longVideoProjectSchema = z.object({
  title: z.string().max(120).default("长视频"),
  sessionId: z.string().max(64).default("default"),
  totalSeconds: z.number().int().min(0).max(3600).default(0),
  clipCount: z.number().int().min(0).max(60).default(0),
  scriptNodeId: z.string().max(64).optional(),
  storyboardNodeId: z.string().max(64).optional(),
  assetNodeIds: z.array(z.string().max(64)).max(40).default([]),
  segmentNodeIds: z.array(z.string().max(64)).max(60).default([]),
  // 当前批次（同一批授权内最多 6 条，服务端任务链逐段接力，不靠用户反复发「继续」）
  batchSegmentIds: z.array(z.string().max(64)).max(6).default([]),
  batchIndex: z.number().int().min(1).max(20).default(1),
  mergedNodeId: z.string().max(64).optional(),
  status: z.enum(["planning", "generating", "waiting_next_batch", "complete", "blocked"]).default("planning"),
  note: z.string().max(500).optional(),
  updatedAt: z.number().default(0),
});
export type LongVideoProject = z.infer<typeof longVideoProjectSchema>;

// 会话项目状态：随画布 JSON 持久化、按 sessionId 区分（新会话/新项目才重置，
// 切换项目时随项目走）。记录当前主题/主体类型/已选方案/完整剧本与分镜文本/
// 角色名单（含物种与设定、对应资产节点）/场景/当前阶段。背景：用户先定
// 「宠物大乱斗」，下一句只说「设计武林决斗、把人物资产做出来」，Agent 却
// 生成了人类角色——只拼节点清单不够，必须有一份所有链路都读的项目状态，
// 用户省略主语时默认继承主题与角色名单，除非明确说换题材/换角色。
const projectCharacterSchema = z.object({
  name: z.string().max(40),
  species: z.string().max(40).default(""),
  description: z.string().max(800).default(""),
  assetNodeId: z.string().max(64).optional(),
  assetTitle: z.string().max(120).optional(),
});
export type ProjectCharacter = z.infer<typeof projectCharacterSchema>;

const projectSceneSchema = z.object({
  name: z.string().max(60),
  description: z.string().max(800).default(""),
  assetNodeId: z.string().max(64).optional(),
  assetTitle: z.string().max(120).optional(),
});
export type ProjectScene = z.infer<typeof projectSceneSchema>;

const sessionProjectStateSchema = z.object({
  sessionId: z.string().max(64),
  theme: z.string().max(120).default(""),
  subjectKind: z.string().max(20).default(""),
  selectedTitle: z.string().max(120).default(""),
  scriptText: z.string().max(20000).default(""),
  storyboardText: z.string().max(20000).default(""),
  characters: z.array(projectCharacterSchema).max(20).default([]),
  scenes: z.array(projectSceneSchema).max(20).default([]),
  stage: z.enum(["选题", "剧本", "资产", "视频", "完成", ""]).default(""),
  updatedAt: z.number().default(0),
});
export type SessionProjectState = z.infer<typeof sessionProjectStateSchema>;

const canvasSchema = z.object({
  nodes: z.array(nodeSchema).max(300),
  edges: z.array(edgeSchema).max(600),
  presets: z.array(presetSchema).max(30).default([]),
  skills: z.array(skillSchema).max(30).default([]),
  background: z.enum(["dots", "grid", "blank"]).default("dots"),
  materialCandidates: z.array(materialCandidateSchema).max(24).default([]),
  materialQuery: z.string().max(200).default(""),
  longVideoProject: longVideoProjectSchema.optional(),
  sessionStates: z.array(sessionProjectStateSchema).max(20).default([]),
});
export type CanvasData = z.infer<typeof canvasSchema>;

const emptyCanvas: CanvasData = {
  nodes: [], edges: [], presets: [], skills: [], background: "dots",
  materialCandidates: [], materialQuery: "", sessionStates: [],
};

function uid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// ---- 整理画布：按连线关系从左到右分层布局（与客户端 App.tsx 的同名实现保持一致） ----
// 无上游的源节点在最左列，下游按最长路径深度逐列向右；连通分量上下分块；
// 列内 barycenter 多轮排序减少交叉并向邻居重心对齐；孤立节点单独成块排在下方；
// 分组与成员作为整体单元平移，内部相对位置不变。
function estimateNodeHeight(n: CanvasNode): number {
  if (n.type === "group") return 460;
  if (n.type === "image" || n.type === "video" || n.type === "subject" || n.type === "panorama") {
    const aspect = n.ratio === "portrait" ? 9 / 16 : n.ratio === "square" ? 1 : 16 / 9;
    return 24 + Math.round(n.w / aspect) + 12;
  }
  if (n.type === "text" || n.type === "note" || n.type === "timeline" || n.type === "director") return 180;
  return 110;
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

  const unitKeyOf = new Map<string, string>();
  for (const n of nodes) {
    if (n.type !== "group") continue;
    try {
      const members = JSON.parse(n.sceneJson ?? "[]") as string[];
      for (const mid of members) unitKeyOf.set(mid, n.id);
    } catch { /* 按独立节点处理 */ }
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
  components.sort((a, b) => {
    const minY = (keys: string[]) => Math.min(...keys.map((k) => units.get(k)?.minY ?? 0));
    return minY(a) - minY(b);
  });

  let cursorY = ORIGIN_Y;
  let contentMaxX = ORIGIN_X;

  for (const comp of components) {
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
    const centerY = (k: string) => (units.get(k)?.minY ?? 0) + (units.get(k)?.h ?? 0) / 2;
    for (const col of columns) col.sort((a, b) => centerY(a) - centerY(b));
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
    const colX: number[] = [];
    {
      let x = ORIGIN_X;
      for (const col of columns) {
        colX.push(x);
        x += Math.max(...col.map((k) => units.get(k)?.w ?? 0)) + COL_GAP;
      }
      contentMaxX = Math.max(contentMaxX, x - COL_GAP);
    }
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

async function loadProject(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
  const existing = rows.find((r) => r.active === 1) ?? rows[0];
  if (existing) return existing;
  const inserted = await db
    .insert(schema.projects)
    .values({ name: "未命名项目", canvasJson: JSON.stringify(emptyCanvas), version: 1, active: 1 })
    .returning();
  const row = inserted[0];
  if (!row) throw new Error("项目初始化失败");
  return row;
}

const LEGACY_TYPE_MAP: Record<string, CanvasNode["type"]> = {
  subject: "image",
  panorama: "image",
  note: "text",
  timeline: "text",
  director: "text",
};

function normalizeCanvas(canvas: CanvasData): CanvasData {
  const fix = (node: CanvasNode): CanvasNode => {
    const mapped = LEGACY_TYPE_MAP[node.type];
    return mapped ? { ...node, type: mapped } : node;
  };
  return {
    ...canvas,
    nodes: canvas.nodes.map(fix),
    presets: canvas.presets.map((preset) => ({ ...preset, nodes: preset.nodes.map(fix) })),
  };
}

function parseCanvas(json: string): CanvasData {
  try {
    const parsed = canvasSchema.safeParse(JSON.parse(json));
    return parsed.success ? normalizeCanvas(parsed.data) : emptyCanvas;
  } catch {
    return emptyCanvas;
  }
}

async function writeCanvas(ctx: Ctx, projectId: number, canvas: CanvasData, name?: string) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
  const current = rows[0];
  const nextVersion = (current?.version ?? 1) + 1;
  await db
    .update(schema.projects)
    .set({
      canvasJson: JSON.stringify(canvas),
      version: nextVersion,
      updatedAt: new Date(),
      ...(name !== undefined ? { name } : {}),
    })
    .where(eq(schema.projects.id, projectId));
  ctx.invalidateQueries();
  return nextVersion;
}

async function mutateCanvas(ctx: Ctx, fn: (canvas: CanvasData) => void) {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  fn(canvas);
  return writeCanvas(ctx, project.id, canvas);
}

async function logUsage(ctx: Ctx, kind: string, label: string, cost: number) {
  const db = ctx.db<typeof schema>();
  await db.insert(schema.usageLog).values({ kind, label, cost });
}

/* ================= Agent 上下文、查重与长视频进度 =================
   背景（用户实录）：同一会话里先做剧本、再生成资产+视频、再说「生成1分钟
   的视频」时，Agent 像新任务一样重建分镜表、重做已有角色三视图、只推进
   1 段就停，还把实现限制说成方法限制。根因有三：历史只取最近 12 条且
   跨会话过滤方式有误；规划提示里没有完整的画布现状与进度；执行层对
   add_* 动作不查重、长视频没有持久化进度也没有同批接力。
   本节提供：会话历史（旧对话摘要+近期原文）、画布清单与进度摘要、
   新建节点前的确定性查重、长视频批次接力与自动合成。 */

function normalizeNodeTitle(title: string): string {
  return title.replace(/[《》「」\s·•・_\-—:：,，.。!！?？/\\|]/g, "").toLowerCase();
}

// 三视图/设定图标题 → 角色名（《林晓三视图》→「林晓」），资产查重的主键
function turnaroundCharacter(title: string): string | null {
  const m = title.match(/^(.{1,24}?)(?:三视图|四视图|设定图|角色设定图|角色设定)/);
  if (!m) return null;
  const name = (m[1] ?? "").replace(/[《》\s·•・]/g, "").trim();
  return name || null;
}

const SEGMENT_CN: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function segmentNumberOf(title: string): number | null {
  const m = title.match(/第\s*(\d+|[一二两三四五六七八九十])\s*(?:段|幕|集)/);
  if (!m) return null;
  const raw = m[1] ?? "";
  return /^\d+$/.test(raw) ? Number(raw) : (SEGMENT_CN[raw] ?? null);
}

function isStoryboardNode(node: CanvasNode): boolean {
  if (node.type !== "text") return false;
  if (node.title.includes("分镜表")) return true;
  const text = node.text ?? "";
  return text.includes("分镜表") && /(接点|路线|首帧)/.test(text);
}
function isScriptNode(node: CanvasNode): boolean {
  if (node.type !== "text" || isStoryboardNode(node)) return false;
  return /(剧本|脚本)/.test(node.title) || (node.text ?? "").includes("剧本");
}
function isAssetNode(node: CanvasNode): boolean {
  return node.type === "image" && (turnaroundCharacter(node.title) !== null || /(资产|设定图|参考图)/.test(node.title));
}

function classifyCanvas(canvas: CanvasData) {
  const scripts = canvas.nodes.filter(isScriptNode);
  const storyboards = canvas.nodes.filter(isStoryboardNode);
  const assets = canvas.nodes.filter(isAssetNode);
  const segments = canvas.nodes
    .filter((n) => n.type === "video" && segmentNumberOf(n.title) !== null)
    .sort((a, b) => (segmentNumberOf(a.title) ?? 0) - (segmentNumberOf(b.title) ?? 0));
  return { scripts, storyboards, assets, segments };
}

// 新建节点前的确定性查重：命中已有节点就复用（连线引用/补生成），不新建。
// 规则：同类型同名；三视图按角色名；分镜表/剧本按项目内同类唯一；长视频
// 分段按段号；第 1 段可复用此前已生成、标题同系列的未编号成片。
function findReusableNode(
  canvas: CanvasData,
  type: CanvasNode["type"],
  title: string,
  opts: { longFormActive?: boolean; categoryReuse?: boolean } = {},
): CanvasNode | null {
  const sameType = canvas.nodes.filter((n) => n.type === type);
  const norm = normalizeNodeTitle(title);
  if (norm) {
    const exact = sameType.find((n) => normalizeNodeTitle(n.title) === norm);
    if (exact) return exact;
  }
  if (type === "image") {
    const ch = turnaroundCharacter(title);
    if (ch) {
      const hit = sameType.find((n) => turnaroundCharacter(n.title) === ch);
      if (hit) return hit;
    }
  }
  if (type === "text" && (opts.longFormActive || opts.categoryReuse)) {
    if (title.includes("分镜表")) {
      const hit = canvas.nodes.find(isStoryboardNode);
      if (hit) return hit;
    }
    if (/(剧本|脚本)/.test(title)) {
      const hit = canvas.nodes.find(isScriptNode);
      if (hit) return hit;
    }
  }
  if (type === "video" && (opts.longFormActive || opts.categoryReuse)) {
    const seg = segmentNumberOf(title);
    if (seg !== null) {
      const bySeg = sameType.find((n) => segmentNumberOf(n.title) === seg);
      if (bySeg) return bySeg;
      if (seg === 1 && opts.longFormActive) {
        const token = (title.split(/[·•|]/)[0] ?? "").replace(/[《》\s]/g, "");
        if (token.length >= 2) {
          const legacy = sameType.find(
            (n) => segmentNumberOf(n.title) === null && Boolean(n.blobKey) && n.title.replace(/[《》\s]/g, "").includes(token),
          );
          if (legacy) return legacy;
        }
      }
    }
  }
  return null;
}

function nodeStatusLabel(node: CanvasNode): string {
  if (node.blobKey) return "已生成";
  if (node.status === "generating") return "生成中";
  if (node.status === "error") return `失败${node.error ? `（${node.error.slice(0, 60)}）` : ""}`;
  return "待生成";
}

// 长视频进度摘要（持久化进度优先，无持久化时按画布节点推导）
function longVideoProgressText(canvas: CanvasData): string {
  const { scripts, storyboards, assets, segments } = classifyCanvas(canvas);
  const progress = canvas.longVideoProject;
  const lines: string[] = [];
  if (progress) {
    lines.push(
      `持久化进度：项目《${progress.title}》，总时长约 ${progress.totalSeconds} 秒、共 ${progress.clipCount} 段，状态 ${progress.status}，当前第 ${progress.batchIndex} 批（本批 ${progress.batchSegmentIds.length} 段）${progress.note ? `；备注：${progress.note}` : ""}。`,
    );
  }
  lines.push(`剧本节点：${scripts.length ? scripts.map((n) => `《${n.title}》`).join("、") : "无"}`);
  lines.push(`分镜表节点：${storyboards.length ? storyboards.map((n) => `《${n.title}》`).join("、") : "无"}`);
  lines.push(`角色/场景资产：${assets.length ? assets.map((n) => `《${n.title}》（${nodeStatusLabel(n)}）`).join("、") : "无"}`);
  const segIds = progress?.segmentNodeIds?.length
    ? progress.segmentNodeIds.map((id) => canvas.nodes.find((n) => n.id === id)).filter((n): n is CanvasNode => Boolean(n))
    : segments;
  lines.push(
    `分段视频进度：${segIds.length
      ? segIds.map((n) => `第${segmentNumberOf(n.title) ?? "?"}段《${n.title}》=${nodeStatusLabel(n)}`).join("；")
      : "尚无分段视频节点"}`,
  );
  return lines.join("\n");
}

// 会话历史：按 sessionId 精确取本会话全部消息；较早部分压成摘要（用户历次
// 要求 + Agent 历次结论要点），最近 30 条保留原文，保证多轮衔接不断线。
async function buildSessionHistoryText(ctx: Ctx, sessionId: string): Promise<string> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.sessionId, sessionId))
    .orderBy(asc(schema.chatMessages.id));
  if (!rows.length) return "（本会话暂无历史）";
  const recent = rows.slice(-30);
  const older = rows.slice(0, -30);
  const parts: string[] = [];
  if (older.length) {
    const userReqs = older.filter((m) => m.role === "user").map((m) => m.content.replace(/\s+/g, " ").slice(0, 140));
    const agentNotes = older.filter((m) => m.role === "assistant").map((m) => m.content.replace(/\s+/g, " ").slice(0, 180));
    parts.push(
      `【较早对话摘要，共 ${older.length} 条】\n用户历次要求：${userReqs.join(" / ") || "无"}\nAgent 历次结论要点：${agentNotes.join(" / ").slice(0, 4000) || "无"}`,
    );
  }
  parts.push(
    `【近期对话原文】\n${recent.map((m) => `${m.role === "user" ? "用户" : "Agent"}：${m.content.slice(0, 900)}`).join("\n")}`,
  );
  return parts.join("\n\n");
}

// 给规划模型的画布现状：全部节点清单（id/标题/类型/状态/有无媒体）+ 连线 +
// 关键节点（剧本/分镜表/资产/分段）的内容摘要 + 长视频进度。
function buildCanvasContextText(canvas: CanvasData): string {
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const inventory = canvas.nodes.length
    ? canvas.nodes.map((n) => `- id=${n.id} [${n.type}] 《${n.title}》 状态=${nodeStatusLabel(n)}${n.blobKey ? " 有媒体" : ""}`).join("\n")
    : "（画布为空）";
  const edges = canvas.edges.length
    ? canvas.edges.map((e) => `${byId.get(e.from)?.title ?? e.from} → ${byId.get(e.to)?.title ?? e.to}`).slice(0, 200).join("；")
    : "（无连线）";
  const { scripts, storyboards, assets, segments } = classifyCanvas(canvas);
  const keyNodes = [...scripts, ...storyboards, ...assets, ...segments];
  const keySeen = new Set<string>();
  const details: string[] = [];
  for (const n of keyNodes) {
    if (keySeen.has(n.id)) continue;
    keySeen.add(n.id);
    const body = (n.text ?? "").trim();
    const prompt = (n.prompt ?? "").trim();
    details.push(
      `《${n.title}》[${n.type}，${nodeStatusLabel(n)}]${body ? ` 内容摘要：${body.slice(0, 1200)}` : ""}${prompt ? ` 提示词：${prompt.slice(0, 400)}` : ""}`,
    );
  }
  return [
    `全部节点清单：\n${inventory}`,
    `连线关系：${edges}`,
    `关键节点内容（剧本/分镜表/资产/分段，续做时必须先读这里再决定动作）：\n${details.join("\n") || "（无）"}`,
    `长视频进度：\n${longVideoProgressText(canvas)}`,
  ].join("\n\n");
}

/* ================= 三视图版式硬约束（统一模板） =================
   用户版式要求（人物与宠物同样适用）：横版宽图，左侧约 1/3 宽为同一角色的
   大近景照（人物=正面面部特写，宠物=头部/面部大近景），右侧依次正面全身、
   侧面全身、背面全身；四处同一角色、同一毛色/服装/配饰；中性站姿、全身
   完整不裁切、浅色纯背景、无文字标签水印、无额外角色。
   模板必须逐字出现在最终实际传入生图模型的提示词里——所有三视图路径
   （规划链 add_image、确定性直达链、Skill、资产补齐链、节点面板重生成）
   都经 enforceTurnaroundTemplate 确定性注入，不能只在回执里声称四联。 */
export const TURNAROUND_TEMPLATE = "TURNAROUND LAYOUT (mandatory, exactly this composition): a single wide horizontal character reference sheet with exactly four depictions of the SAME character arranged left to right: (1) LEFT PANEL occupying about one third of the image width: a LARGE CLOSE-UP portrait — for a human character a front-facing face close-up, for a pet or animal character a large front-facing head-and-face close-up with the head big and clearly visible; (2) front full-body standing view; (3) strict side-profile full-body standing view; (4) back full-body standing view. All four depictions are the same individual character: identical face and facial features, identical fur or hair color and pattern, identical outfit design and colors, identical accessories. Neutral standing pose, limbs relaxed and hanging naturally at the sides, full body fully visible, feet and paws not cropped. Plain clean light-gray to white background, even soft lighting, no scenery, no props. No text, no labels, no watermark, no extra characters.";

function isTurnaroundLike(title: string, prompt?: string): boolean {
  return /(三视图|四视图|设定图|角色设定|角色资产|turnaround)/i.test(title)
    || /(turnaround|character reference sheet|three-view)/i.test(prompt ?? "");
}

// 把统一模板逐字注入实际生图提示词（已含模板则不重复）；主体为宠物时再加
// 一句确定性守卫，防止扩写把宠物写成人类。
function enforceTurnaroundTemplate(prompt: string, subjectKind?: string): string {
  let out = prompt.trim();
  if (!out.includes("TURNAROUND LAYOUT")) {
    out = `${out}\n${TURNAROUND_TEMPLATE}`;
  }
  if (subjectKind && /宠物|动物|pet|animal/i.test(subjectKind) && !/not a human/i.test(out)) {
    out = `${out}\nThe character is a pet animal, not a human person: keep the animal's species, fur color and pattern, and any pet accessories exactly as described.`;
  }
  return out.slice(0, 4000);
}

/* ================= 会话项目状态：读写、注入、资产关联 ================= */

function getSessionState(canvas: CanvasData, sessionId: string): SessionProjectState | undefined {
  return canvas.sessionStates.find((s) => s.sessionId === sessionId);
}

function ensureSessionState(canvas: CanvasData, sessionId: string): SessionProjectState {
  let st = canvas.sessionStates.find((s) => s.sessionId === sessionId);
  if (!st) {
    st = {
      sessionId, theme: "", subjectKind: "", selectedTitle: "", scriptText: "",
      storyboardText: "", characters: [], scenes: [], stage: "", updatedAt: Date.now(),
    };
    canvas.sessionStates.push(st);
    if (canvas.sessionStates.length > 20) canvas.sessionStates = canvas.sessionStates.slice(-20);
  }
  return st;
}

// 把状态里每个角色/场景与画布上的资产图片节点关联：按标题含角色名匹配
// （优先已有成片、优先三视图类）。没有对应具体角色名的泛用图（如
// 《宠物三视图设定图》）不会被算作某个角色的资产。
function linkStateAssets(canvas: CanvasData, st: SessionProjectState): void {
  const images = canvas.nodes.filter((n) => n.type === "image");
  for (const ch of st.characters) {
    const linked = ch.assetNodeId ? images.find((n) => n.id === ch.assetNodeId) : undefined;
    if (linked?.blobKey) { ch.assetTitle = linked.title; continue; }
    const candidates = images.filter((n) => n.title.includes(ch.name));
    const best = candidates.find((n) => n.blobKey && isTurnaroundLike(n.title, n.prompt))
      ?? candidates.find((n) => Boolean(n.blobKey))
      ?? candidates.find((n) => isTurnaroundLike(n.title, n.prompt))
      ?? candidates[0];
    if (best) { ch.assetNodeId = best.id; ch.assetTitle = best.title; }
  }
  for (const sc of st.scenes) {
    const linked = sc.assetNodeId ? images.find((n) => n.id === sc.assetNodeId) : undefined;
    if (linked?.blobKey) { sc.assetTitle = linked.title; continue; }
    const best = images.find((n) => n.title.includes(sc.name) && n.blobKey) ?? images.find((n) => n.title.includes(sc.name));
    if (best) { sc.assetNodeId = best.id; sc.assetTitle = best.title; }
  }
}

// 角色名单里还没有已生成资产图的角色（节点不存在，或节点还没有成片）
function missingStateCharacters(canvas: CanvasData, st: SessionProjectState): ProjectCharacter[] {
  linkStateAssets(canvas, st);
  return st.characters.filter((ch) => {
    const node = ch.assetNodeId ? canvas.nodes.find((n) => n.id === ch.assetNodeId) : undefined;
    return !node?.blobKey;
  });
}

// 给各链路读的项目状态文本：主题/主体/名单/阶段/剧本与分镜摘要
function buildProjectStateText(canvas: CanvasData, sessionId: string): string {
  const st = getSessionState(canvas, sessionId);
  if (!st || (!st.theme && !st.characters.length && !st.scriptText)) return "（本会话尚无已登记的项目状态）";
  linkStateAssets(canvas, st);
  const lines: string[] = [];
  if (st.theme) lines.push(`当前主题/题材：${st.theme}`);
  if (st.subjectKind) lines.push(`主体类型：${st.subjectKind}（用户没有明确说换题材/换角色时，所有角色与资产都必须是这个主体类型；用户口中的「人物资产」在本项目里指角色资产，不要生成与主体类型不符的角色）`);
  if (st.selectedTitle) lines.push(`已选方案：${st.selectedTitle}`);
  if (st.stage) lines.push(`当前阶段：${st.stage}（选题→剧本→资产→视频）`);
  if (st.characters.length) {
    lines.push(`角色名单（共 ${st.characters.length} 个，逐字为准）：\n${st.characters.map((c) => {
      const node = c.assetNodeId ? canvas.nodes.find((n) => n.id === c.assetNodeId) : undefined;
      return `- ${c.name}${c.species ? `（${c.species}）` : ""}：${c.description || "（无详细设定）"}；资产：${node?.blobKey ? `已有《${node.title}》` : "缺失，待生成"}`;
    }).join("\n")}`);
  }
  if (st.scenes.length) {
    lines.push(`场景名单：${st.scenes.map((s) => {
      const node = s.assetNodeId ? canvas.nodes.find((n) => n.id === s.assetNodeId) : undefined;
      return `${s.name}${node?.blobKey ? `（已有资产图《${node.title}》）` : "（缺资产图）"}`;
    }).join("、")}`);
  }
  if (st.scriptText) lines.push(`已定稿剧本（摘要，续做时以此为准，不要另起一版）：\n${st.scriptText.slice(0, 2500)}`);
  if (st.storyboardText) lines.push(`已定稿分镜（摘要）：\n${st.storyboardText.slice(0, 1500)}`);
  return lines.join("\n");
}

// 用户明确要求把文本放到画布时才建文本节点；否则文本成果只进聊天与状态
function detectExplicitTextNodeRequest(msg: string): boolean {
  return /(放到画布|放画布|放进画布|建.*文本节点|建个节点|建一个节点|插入画布|存到画布|加到画布|保存到画布|落到画布|生成.*文本节点|创建.*文本节点)/.test(msg);
}

// 「生成所有的动物/全部角色资产」类请求：按角色名单补齐，不走规划模型
function detectAllAssetsIntent(msg: string): boolean {
  if (!/(所有|全部|全都|统统|每一个|每个)/.test(msg)) return false;
  return /(动物|宠物|角色|主角|资产|三视图|设定图)/.test(msg) || /(生成|补齐|做出来|补上)/.test(msg);
}

// 同一画布可能并存多个项目（多部片子的节点混在一起）：长视频进度只能收
// 与本片剧本/分镜表同连通分量的分段，否则会把别的片子的片段算进进度、
// 甚至拼进成片。以分镜表（无则剧本）为锚点做无向连通分量过滤；分量内
// 没有分段时退回标题同系列（锚点标题首段 token）匹配。
function filterSegmentsForProject(canvas: CanvasData, segments: CanvasNode[]): CanvasNode[] {
  const { scripts, storyboards } = classifyCanvas(canvas);
  const anchor = storyboards[0] ?? scripts[0];
  if (!anchor) return segments;
  const adj = new Map<string, Set<string>>();
  for (const e of canvas.edges) {
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    if (!adj.has(e.to)) adj.set(e.to, new Set());
    adj.get(e.from)?.add(e.to);
    adj.get(e.to)?.add(e.from);
  }
  const comp = new Set<string>([anchor.id]);
  const queue = [anchor.id];
  while (queue.length) {
    const cur = queue.pop() as string;
    for (const nb of adj.get(cur) ?? []) {
      if (!comp.has(nb)) { comp.add(nb); queue.push(nb); }
    }
  }
  const inComp = segments.filter((s) => comp.has(s.id));
  if (inComp.length) return inComp;
  const token = (anchor.title.split(/[·•|]/)[0] ?? "").replace(/[《》\s]/g, "");
  if (token.length >= 2) {
    const byToken = segments.filter((s) => s.title.replace(/[《》\s]/g, "").includes(token));
    if (byToken.length) return byToken;
  }
  return segments;
}

function filterAssetsForProject(canvas: CanvasData, assets: CanvasNode[]): CanvasNode[] {
  const { scripts, storyboards } = classifyCanvas(canvas);
  const anchor = storyboards[0] ?? scripts[0];
  if (!anchor) return assets;
  const adj = new Map<string, Set<string>>();
  for (const e of canvas.edges) {
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    if (!adj.has(e.to)) adj.set(e.to, new Set());
    adj.get(e.from)?.add(e.to);
    adj.get(e.to)?.add(e.from);
  }
  const comp = new Set<string>([anchor.id]);
  const queue = [anchor.id];
  while (queue.length) {
    const cur = queue.pop() as string;
    for (const nb of adj.get(cur) ?? []) {
      if (!comp.has(nb)) { comp.add(nb); queue.push(nb); }
    }
  }
  const inComp = assets.filter((a) => comp.has(a.id));
  return inComp.length ? inComp : assets;
}

// 发起一段长视频分段的生成：连入的上游图片按连线顺序作参考图真实传入。
// 单张参考图在服务端读取/校验失败时跳过该图继续（并在 genInfo 注明），
// 不让一张图把整段、整条任务链卡死；全部参考图都不可用才放弃发起。
async function launchSegmentGeneration(ctx: Ctx, segmentId: string): Promise<{ ok: boolean; error?: string }> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const node = canvas.nodes.find((n) => n.id === segmentId);
  if (!node) return { ok: false, error: "分段节点不存在" };
  if (node.blobKey) return { ok: true };
  if (node.status === "generating") return { ok: true };
  if (!node.prompt?.trim()) return { ok: false, error: `分段《${node.title}》还没有提示词，无法生成` };
  const upstreamImages = canvas.edges
    .filter((e) => e.to === segmentId)
    .map((e) => canvas.nodes.find((n) => n.id === e.from))
    .filter((n): n is CanvasNode => Boolean(n && n.type === "image" && n.blobKey));
  const seenUpstream = new Set<string>();
  const dedupedUpstream = upstreamImages.filter((n) => {
    if (seenUpstream.has(n.id)) return false;
    seenUpstream.add(n.id);
    return true;
  });
  let refs: VideoRefFrame[] = [];
  const skippedRefs: string[] = [];
  for (const img of dedupedUpstream.slice(0, 5)) {
    const prepared = await prepareSpawnRefs(ctx, segmentId, [{ node: img, role: "ref" as const }]);
    if (prepared.error) skippedRefs.push(img.title);
    else refs.push(...prepared.refs);
  }
  if (dedupedUpstream.length && refs.length === 0) {
    return { ok: false, error: `分段《${node.title}》的参考图全部无法从服务端读取（${skippedRefs.join("、")}），未发起生成` };
  }
  const passedImages = dedupedUpstream.slice(0, 5).filter((n) => !skippedRefs.includes(n.title));
  await mutateCanvas(ctx, (c) => {
    const target = c.nodes.find((n) => n.id === segmentId);
    if (target) {
      target.status = "generating";
      target.error = undefined;
      target.errorAt = undefined;
      target.genStartedAt = Date.now();
      if (passedImages.length || skippedRefs.length) {
        target.genInfo = [
          passedImages.length ? `长视频任务链生成：上游参考图按连线顺序传入：${passedImages.map((n, i) => `参考图${i + 1}=《${n.title}》`).join("、")}（未设首帧）；参考图来源：服务端原图（已转码校验）` : "",
          skippedRefs.length ? `以下参考图服务端读取失败、本段已跳过：${skippedRefs.join("、")}` : "",
        ].filter(Boolean).join("；").slice(0, 600);
      }
    }
  });
  const spawned = await spawnVideoTask(ctx, segmentId, node.prompt, node.camera || "无", node.duration || 10, refs);
  if (!spawned.ok) {
    await mutateCanvas(ctx, (c) => {
      const target = c.nodes.find((n) => n.id === segmentId);
      if (target) {
        target.status = "error";
        target.error = (spawned.error ?? "视频任务启动失败").slice(0, 300);
        target.errorAt = Date.now();
        target.genStartedAt = undefined;
      }
    });
    return { ok: false, error: spawned.error ?? "视频任务启动失败" };
  }
  return { ok: true };
}

// 本批片段全部到齐后自动合成：单批即全片时合成为完整视频；多批时先合成
// 本批，全部段齐后再合成总片。合成走服务端直读资产（mergeBlobVideos），
// 不需要客户端参与。失败如实标 blocked 并说明卡点，不冒充方法限制。
async function mergeLongVideoIfReady(ctx: Ctx): Promise<void> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const progress = canvas.longVideoProject;
  if (!progress || !progress.segmentNodeIds.length) return;
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const batchNodes = progress.batchSegmentIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n));
  if (!batchNodes.length || batchNodes.some((n) => !n.blobKey)) return;
  const allNodes = progress.segmentNodeIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n));
  const allDone = allNodes.length === progress.segmentNodeIds.length && allNodes.every((n) => n.blobKey);
  const isFinal = allDone;
  const mergeNodes = isFinal ? allNodes : batchNodes;
  const title = isFinal ? `${progress.title}·完整视频` : `${progress.title}·第${progress.batchIndex}批合成`;
  const existingMerged = canvas.nodes.find(
    (n) => n.type === "video" && n.title === title && Boolean(n.blobKey)
      && JSON.stringify(n.clips ?? []) === JSON.stringify(mergeNodes.map((x) => x.id)),
  );
  if (existingMerged) {
    await mutateCanvas(ctx, (c) => {
      if (!c.longVideoProject) return;
      c.longVideoProject.mergedNodeId = existingMerged.id;
      c.longVideoProject.status = isFinal ? "complete" : "waiting_next_batch";
      c.longVideoProject.updatedAt = Date.now();
    });
    return;
  }
  if (mergeNodes.some((n) => !n.blobKey)) return;
  const blobKeys = mergeNodes.map((n) => n.blobKey).filter((k): k is string => Boolean(k));
  if (blobKeys.length !== mergeNodes.length || blobKeys.length < 2) return;
  let mergedNodeId = "";
  let alreadyMerging = false;
  await mutateCanvas(ctx, (c) => {
    const sameClips = (n: CanvasNode) => n.type === "video" && n.title === title
      && JSON.stringify(n.clips ?? []) === JSON.stringify(mergeNodes.map((x) => x.id));
    const inFlight = c.nodes.find((n) => sameClips(n) && n.status === "generating");
    if (inFlight) {
      // 已有一次合成在途（回调与 getState 自愈可能并发走到这里）：不重复发起
      mergedNodeId = inFlight.id;
      alreadyMerging = true;
      return;
    }
    const failedBefore = c.nodes.find((n) => sameClips(n) && n.status === "error");
    if (failedBefore) {
      // 重试合成复用上次失败的合成节点，不再堆新的失败节点
      mergedNodeId = failedBefore.id;
      failedBefore.status = "generating";
      failedBefore.error = undefined;
      failedBefore.errorAt = undefined;
      return;
    }
    mergedNodeId = uid("n");
    const maxX = c.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
    c.nodes.push({
      id: mergedNodeId,
      type: "video",
      x: c.nodes.length ? maxX + 80 : 80,
      y: 80,
      w: 380,
      title,
      prompt: "",
      status: "generating",
      ratio: "landscape",
      camera: "无",
      duration: 10,
      clips: mergeNodes.map((n) => n.id),
      genInfo: `长视频自动合成：由 ${mergeNodes.length} 段按顺序拼接：${mergeNodes.map((n) => `《${n.title}》`).join(" → ")}`.slice(0, 600),
    });
    for (const seg of mergeNodes) c.edges.push({ id: uid("e"), from: seg.id, to: mergedNodeId });
  });
  if (alreadyMerging) return;
  const db = ctx.db<typeof schema>();
  try {
    // 成片经分块通道回 action 再 blobs.put 注册：整段 base64 回传会被
    // daemon 响应截断（42MB 成片实测 truncated）；privileged 直写 blob
    // 对象目录也不行——ctx.blobs 有注册表，直写文件 getUrl 报 not
    // found。begin 在服务端合并并把成片留在临时区，action 分块取回
    // 字节组装后 put，这是唯一两头都可靠的路径。
    const key = `videos/${uid("merged")}.mp4`;
    const begin = await ctx.executePrivileged(privilegedContracts.mergeBlobVideosBegin, {
      spaceDir: ctx.spaceDir,
      blobKeys,
    });
    try {
      const CHUNK = 6_000_000;
      const all = new Uint8Array(begin.bytes);
      for (let offset = 0; offset < begin.bytes; offset += CHUNK) {
        const part = await ctx.executePrivileged(privilegedContracts.mergeBlobChunk, {
          spaceDir: ctx.spaceDir,
          mergeId: begin.mergeId,
          offset,
          length: Math.min(CHUNK, begin.bytes - offset),
        });
        all.set(base64ToBytes(part.dataBase64), offset);
      }
      await ctx.blobs.put(key, all, { contentType: "video/mp4" });
    } finally {
      await ctx.executePrivileged(privilegedContracts.mergeBlobEnd, {
        spaceDir: ctx.spaceDir,
        mergeId: begin.mergeId,
      }).catch(() => undefined);
    }
    const merged = { durationSec: begin.durationSec };
    const url = await ctx.blobs.getUrl(key);
    await mutateCanvas(ctx, (c) => {
      const node = c.nodes.find((n) => n.id === mergedNodeId);
      if (node) {
        node.blobKey = key;
        node.url = url;
        node.contentType = "video/mp4";
        node.status = "idle";
        node.error = undefined;
        node.duration = Math.max(1, Math.round(merged.durationSec));
        node.genInfo = `${node.genInfo ?? ""}；总时长约 ${merged.durationSec} 秒`.slice(0, 600);
      }
      // 合成成功后清掉同名同片单的历史失败合成节点（及其连线）：只复用
      // 一个失败节点重试时，另一个更早的失败副本曾与成片并存，让用户
      // 误以为合成没成功。失败历史留在聊天消息里，不留在画布上冒充现状。
      const staleFailed = c.nodes.filter(
        (n) => n.id !== mergedNodeId && n.type === "video" && n.status === "error"
          && n.title === title && JSON.stringify(n.clips ?? []) === JSON.stringify(mergeNodes.map((x) => x.id)),
      );
      if (staleFailed.length > 0) {
        const staleIds = new Set(staleFailed.map((n) => n.id));
        c.nodes = c.nodes.filter((n) => !staleIds.has(n.id));
        c.edges = c.edges.filter((e) => !staleIds.has(e.from) && !staleIds.has(e.to));
      }
      if (c.longVideoProject) {
        c.longVideoProject.mergedNodeId = mergedNodeId;
        c.longVideoProject.status = isFinal ? "complete" : "waiting_next_batch";
        c.longVideoProject.note = isFinal ? "全部段已生成并合成完整视频" : `第 ${c.longVideoProject.batchIndex} 批已合成，等下一批`;
        c.longVideoProject.updatedAt = Date.now();
      }
    });
    await attachVideoPoster(ctx, mergedNodeId);
    await logUsage(ctx, "merge", `长视频自动合成：${mergeNodes.length} 段，总时长约 ${merged.durationSec} 秒`, 0);
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: isFinal
        ? `长视频《${progress.title}》的 ${mergeNodes.length} 段已全部生成完成，并已自动按顺序合成完整视频节点《${title}》（约 ${merged.durationSec} 秒），点节点即可播放/下载。`
        : `长视频《${progress.title}》第 ${progress.batchIndex} 批 ${mergeNodes.length} 段已生成并合成《${title}》（约 ${merged.durationSec} 秒）。还剩后续批次，你说「继续」我接着推进，全部齐了再合成总片。`,
      sessionId: progress.sessionId,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "合成失败";
    await mutateCanvas(ctx, (c) => {
      const node = c.nodes.find((n) => n.id === mergedNodeId);
      if (node) {
        node.status = "error";
        node.error = `自动合成失败：${message}`.slice(0, 500);
      }
      if (c.longVideoProject) {
        c.longVideoProject.status = "blocked";
        c.longVideoProject.note = `自动合成失败：${message}`.slice(0, 300);
        c.longVideoProject.updatedAt = Date.now();
      }
    });
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `长视频《${progress.title}》本批片段都已生成，但自动合成这一步失败了：${message.slice(0, 200)}。片段都还在画布上没有丢，你说「继续」我会先重试合成，不会重新生成片段。`,
      sessionId: progress.sessionId,
    });
  }
  ctx.invalidateQueries();
}

// 一段长视频生成完成后的接力：同批还有待生成段 → 直接发起下一段（同一批
// 授权内逐段顺序生成，不需要用户再发消息）；本批齐了 → 自动合成。
async function advanceLongVideoAfterSegment(ctx: Ctx, completedNodeId: string): Promise<void> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const progress = canvas.longVideoProject;
  if (!progress || !progress.batchSegmentIds.includes(completedNodeId)) return;
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const batchNodes = progress.batchSegmentIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n));
  if (batchNodes.some((n) => n.status === "generating")) return;
  const failed = batchNodes.find((n) => !n.blobKey && n.status === "error");
  if (failed) {
    const db = ctx.db<typeof schema>();
    await mutateCanvas(ctx, (c) => {
      if (!c.longVideoProject) return;
      c.longVideoProject.status = "blocked";
      c.longVideoProject.note = `分段《${failed.title}》生成失败，任务链暂停`.slice(0, 300);
      c.longVideoProject.updatedAt = Date.now();
    });
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `长视频《${progress.title}》推进到《${failed.title}》时生成失败，任务链已暂停（已完成的段都保留着）。失败原因在该节点上，你说「继续」我会从这一段重试，不重做已完成的段。`,
      sessionId: progress.sessionId,
    });
    ctx.invalidateQueries();
    return;
  }
  const next = batchNodes.find((n) => !n.blobKey);
  if (next) {
    const launched = await launchSegmentGeneration(ctx, next.id);
    if (launched.ok) {
      // 逐段进度必须在聊天里可见：哪段刚完成、下一段已自动开始、本批
      // 还剩几段——不能只动节点状态让用户对着黑底占位猜链还活着没。
      const db = ctx.db<typeof schema>();
      const completedNode = byId.get(completedNodeId);
      const doneCount = batchNodes.filter((n) => n.blobKey).length;
      await db.insert(schema.chatMessages).values({
        role: "assistant",
        content: `长视频《${progress.title}》进度：${completedNode ? `《${completedNode.title}》已生成完成` : "上一段已生成完成"}（本批 ${doneCount}/${batchNodes.length} 段），已自动开始生成下一段《${next.title}》，不用再发消息；本批全部生成完会自动合成完整视频。`,
        sessionId: progress.sessionId,
      });
      ctx.invalidateQueries();
    }
    if (!launched.ok) {
      const db = ctx.db<typeof schema>();
      await mutateCanvas(ctx, (c) => {
        if (!c.longVideoProject) return;
        c.longVideoProject.status = "blocked";
        c.longVideoProject.note = `分段《${next.title}》发起失败：${launched.error ?? ""}`.slice(0, 300);
        c.longVideoProject.updatedAt = Date.now();
      });
      await db.insert(schema.chatMessages).values({
        role: "assistant",
        content: `长视频《${progress.title}》下一段《${next.title}》没能发起生成：${(launched.error ?? "").slice(0, 200)}。已完成的段都保留着，你说「继续」我从这一段接着推。`,
        sessionId: progress.sessionId,
      });
      ctx.invalidateQueries();
    }
    return;
  }
  await mergeLongVideoIfReady(ctx);
}

// 开始/续推一批长视频：取进度里尚未完成的段（最多 6 条=一批），发起第一段，
// 其余由 completeVideoNode 回调接力。返回本轮动作摘要供回执使用。
async function startLongVideoBatch(
  ctx: Ctx,
  sessionId: string,
): Promise<{ started: string[]; generating: string[]; remaining: number; allDone: boolean; blocked?: string }> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const progress = canvas.longVideoProject;
  if (!progress) return { started: [], generating: [], remaining: 0, allDone: false };
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const allSegNodes = progress.segmentNodeIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n));
  // 进度卫生：剔除混入的其他片子的分段（旧进度可能把同画布别的项目算进来）
  const segments = filterSegmentsForProject(canvas, allSegNodes);
  if (segments.length && segments.length !== allSegNodes.length) {
    const keep = new Set(segments.map((n) => n.id));
    await mutateCanvas(ctx, (c) => {
      if (!c.longVideoProject) return;
      c.longVideoProject.segmentNodeIds = c.longVideoProject.segmentNodeIds.filter((id) => keep.has(id));
      c.longVideoProject.batchSegmentIds = c.longVideoProject.batchSegmentIds.filter((id) => keep.has(id));
      c.longVideoProject.updatedAt = Date.now();
    });
  }
  const generating = segments.filter((n) => n.status === "generating");
  if (generating.length) {
    return { started: [], generating: generating.map((n) => n.title), remaining: segments.filter((n) => !n.blobKey).length, allDone: false };
  }
  const pending = segments.filter((n) => !n.blobKey);
  if (!pending.length) {
    await mergeLongVideoIfReady(ctx);
    return { started: [], generating: [], remaining: 0, allDone: true };
  }
  const batch = pending.slice(0, 6);
  const batchIndex = progress.status === "waiting_next_batch" || progress.batchSegmentIds.some((id) => byId.get(id)?.blobKey)
    ? progress.batchIndex + (progress.batchSegmentIds.length && progress.batchSegmentIds.every((id) => byId.get(id)?.blobKey) ? 1 : 0)
    : progress.batchIndex;
  await mutateCanvas(ctx, (c) => {
    if (!c.longVideoProject) return;
    c.longVideoProject.sessionId = sessionId;
    c.longVideoProject.batchSegmentIds = batch.map((n) => n.id);
    c.longVideoProject.batchIndex = Math.max(1, batchIndex);
    c.longVideoProject.status = "generating";
    c.longVideoProject.note = `本批 ${batch.length} 段生成中（任务链逐段接力）`;
    c.longVideoProject.updatedAt = Date.now();
  });
  const first = batch[0];
  if (!first) return { started: [], generating: [], remaining: pending.length, allDone: false };
  const launched = await launchSegmentGeneration(ctx, first.id);
  if (!launched.ok) {
    await mutateCanvas(ctx, (c) => {
      if (!c.longVideoProject) return;
      c.longVideoProject.status = "blocked";
      c.longVideoProject.note = `分段《${first.title}》发起失败：${launched.error ?? ""}`.slice(0, 300);
      c.longVideoProject.updatedAt = Date.now();
    });
    return { started: [], generating: [], remaining: pending.length, allDone: false, blocked: launched.error };
  }
  return {
    started: [first.title],
    generating: [],
    remaining: Math.max(0, pending.length - batch.length),
    allDone: false,
  };
}

// 任务链自愈（getState 每次读取时调用）：长视频批次的接力只挂在
// completeVideoNode 回调上——回调丢失、进程重启、用户关掉页面时链会
// 静默停住（生产实证：进度在册但没有任何机制再推它）。这里做三件事：
// ①某段 generating 超过阈值仍无回调 → 看门狗判该段失败、进度标
// blocked、对话里明确说明卡点与重试方式，绝不无声消失；
// ②链停滞（无段在生成、仍有待生成段、进度非 blocked/complete、且
// 距上次进度更新已超过 60 秒，避开同轮 agentChat 登记→发起的正常
// 窗口）→ 自动从下一段接力，并落一条对话说明是自动续跑的；
// ③全部段已齐但合成没落 → 补合成。blocked（明确失败）与
// waiting_next_batch（等用户说继续做下一批）不在打开页面时自动
// 重试，避免反复烧额度。返回是否动过画布（getState 据此重读）。
const STALE_SEGMENT_MS = 20 * 60 * 1000;
const CHAIN_RESUME_QUIET_MS = 60 * 1000;
async function resumeLongVideoChain(ctx: Ctx): Promise<boolean> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const progress = canvas.longVideoProject;
  if (!progress || !progress.segmentNodeIds.length) return false;
  if (progress.status === "complete" || progress.status === "waiting_next_batch") {
    // 已完成项目的一次性清扫：与成片同名同片单的历史失败合成节点若还
    // 躺在画布上，会让用户误以为合成没成功——清掉（失败历史在聊天里）。
    if (progress.status === "complete" && progress.mergedNodeId) {
      const mergedNode = canvas.nodes.find((n) => n.id === progress.mergedNodeId);
      if (mergedNode?.blobKey) {
        const stale = canvas.nodes.filter(
          (n) => n.id !== mergedNode.id && n.type === "video" && n.status === "error"
            && n.title === mergedNode.title
            && JSON.stringify(n.clips ?? []) === JSON.stringify(mergedNode.clips ?? []),
        );
        if (stale.length > 0) {
          const staleIds = new Set(stale.map((n) => n.id));
          await mutateCanvas(ctx, (c) => {
            c.nodes = c.nodes.filter((n) => !staleIds.has(n.id));
            c.edges = c.edges.filter((e) => !staleIds.has(e.from) && !staleIds.has(e.to));
          });
          return true;
        }
      }
    }
    return false;
  }
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const segs = progress.segmentNodeIds
    .map((id) => byId.get(id))
    .filter((n): n is CanvasNode => Boolean(n));
  if (!segs.length) return false;
  const db = ctx.db<typeof schema>();
  // ① 看门狗：generating 超时无回调的那一段
  const stale = segs.find(
    (n) => n.status === "generating" && n.genStartedAt && Date.now() - n.genStartedAt > STALE_SEGMENT_MS,
  );
  if (stale) {
    await mutateCanvas(ctx, (c) => {
      const node = c.nodes.find((n) => n.id === stale.id);
      if (node) {
        node.status = "error";
        node.error = "生成任务超时且没有回报结果（任务链看门狗判定），可重试这一段";
        node.errorAt = Date.now();
        node.genStartedAt = undefined;
      }
      if (c.longVideoProject) {
        c.longVideoProject.status = "blocked";
        c.longVideoProject.note = `分段《${stale.title}》生成超时未回报，任务链暂停`.slice(0, 300);
        c.longVideoProject.updatedAt = Date.now();
      }
    });
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `长视频《${progress.title}》的《${stale.title}》生成任务超时且一直没有回报结果，任务链已暂停在这一段（已完成的段都保留着，没有整链消失）。点开这个节点重新生成这一段，或直接说「继续」，我会从这一段重试，不重做已完成的段。`,
      sessionId: progress.sessionId,
    });
    ctx.invalidateQueries();
    return true;
  }
  if (segs.some((n) => n.status === "generating")) return false; // 链还活着
  if (progress.status === "blocked") return false; // 明确失败等用户重试，不在打开页面时自动烧额度
  // ③ 段全齐但没合成完：补合成（合成失败会在 merge 内标 blocked 并落对话）。
  // 必须排在 blocked 判断之后：合成失败本身就会把进度标 blocked，若不
  // 挡住，每次打开画布都会自动重试合成、重复建节点、重复落失败消息。
  if (segs.every((n) => n.blobKey)) {
    await mergeLongVideoIfReady(ctx);
    return (await loadProject(ctx)).canvasJson !== project.canvasJson;
  }
  const pending = segs.filter((n) => !n.blobKey);
  if (!pending.length) return false;
  if (Date.now() - (progress.updatedAt || 0) < CHAIN_RESUME_QUIET_MS) return false;
  // ② 静默停滞：自动接力下一段（startLongVideoBatch 内部会把错误段
  // 当待生成段重试、把已完成段跳过，本批上限 6 段不变）
  const batch = await startLongVideoBatch(ctx, progress.sessionId);
  if (batch.blocked) {
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `打开画布时想自动续跑《${progress.title}》，但下一段没能发起：${batch.blocked.slice(0, 200)}。已完成的段都保留着，处理好后说「继续」我从这一段接着推。`,
      sessionId: progress.sessionId,
    });
    ctx.invalidateQueries();
    return true;
  }
  if (batch.started.length) {
    const doneCount = segs.filter((n) => n.blobKey).length;
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `打开画布时检测到《${progress.title}》的任务链之前停住了：已完成 ${doneCount}/${segs.length} 段，已自动从《${batch.started[0]}》接着生成，同一批内逐段自动接力、齐了自动合成；已完成的段和已有资产都不会重做。`,
      sessionId: progress.sessionId,
    });
    ctx.invalidateQueries();
    return true;
  }
  return false;
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.includes(",") ? (b64.split(",")[1] ?? "") : b64;
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/* ================= 视频海报帧（缩略图） =================
   诊断（2026-12-09.10）：用户报「画布的视频不见了」——截图里图片/文本
   节点正常，多个已有视频节点只剩黑底+播放三角+时长角标。逐项核查：
   节点 blobKey/url 齐全、status=idle，资产存储里的 mp4 本体完好
   （ffprobe 可完整解码，h264/aac 1280×720 10 秒，moov 在文件头）。
   结论：媒体没丢、地址没失效；缺的是海报缩略图——节点常态只放一个
   <video preload="metadata">，没有 poster、没有 seek，浏览器/WebView
   在多视频并发时不保证绘制首帧，于是只剩黑底。修复：服务端从成片
   本地抽帧（ffmpeg，不耗生成额度）存为海报 blob，节点常态渲染静态图；
   新成片在回写时即抽，存量节点在 getState 时补抽并落库（每轮最多
   4 个，打开几次补齐），抽不到（文件真损坏）时保持无海报、由前端
   seek 兜底出帧并如实显示加载失败态，不冒充恢复。 */

async function makeVideoPoster(
  ctx: Ctx,
  videoBlobKey: string,
  nodeId: string,
): Promise<{ posterBlobKey: string; posterUrl: string } | null> {
  try {
    const frame = await ctx.executePrivileged(privilegedContracts.extractBlobVideoPoster, {
      spaceDir: ctx.spaceDir,
      blobKey: videoBlobKey,
    });
    const key = `posters/${nodeId}.jpg`;
    await ctx.blobs.put(key, base64ToBytes(frame.dataBase64), { contentType: "image/jpeg" });
    return { posterBlobKey: key, posterUrl: await ctx.blobs.getUrl(key) };
  } catch {
    return null;
  }
}

// 给指定视频节点补海报（已有则跳过）：抽帧在 mutateCanvas 之外做，
// 成功后才落库；失败静默（节点保持无海报，前端有兜底），不阻塞主流程。
async function attachVideoPoster(ctx: Ctx, nodeId: string): Promise<void> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const node = canvas.nodes.find((n) => n.id === nodeId);
  if (!node || node.type !== "video" || !node.blobKey || node.posterBlobKey) return;
  const poster = await makeVideoPoster(ctx, node.blobKey, nodeId);
  if (!poster) return;
  await mutateCanvas(ctx, (c) => {
    const n = c.nodes.find((x) => x.id === nodeId);
    if (n && n.blobKey && !n.posterBlobKey) {
      n.posterBlobKey = poster.posterBlobKey;
      n.posterUrl = poster.posterUrl;
    }
  });
}

// 参考图字节的首选来源是服务端资产存储里的原图（按节点 blobKey 直读并
// 转码校验），客户端 canvas 导出只作回退：旧版/缓存页面的导出字节不可控
// （历史上出现过 1x1 坏导出），是参考图解码失败反复出现的结构性来源。
// 返回的 dataBase64 已是校验过的基线 JPEG。
// 2026-12-09.4 起两条来源都拿不到时直接抛错点名：此前回退为空字节继续
// 往下走、或客户端干脆在本地 img.decode() 阶段就抛错（浏览器原始英文
// "The source image cannot be decoded." 被客户端 onError 原样写回节点，
// 请求根本没到达服务端，落盘/转码证据全无，几轮都误判成服务端问题）。
// 现在客户端对有 blobKey 的节点不传字节（传空串），本函数直读原图；
// 两条来源都为空是真异常，必须在这里明确失败，不许静默降级。
async function resolveRefImageJpeg(
  ctx: Ctx,
  node: CanvasNode | undefined,
  clientDataBase64: string,
): Promise<{ dataBase64: string; fromBlob: boolean }> {
  if (node?.blobKey) {
    try {
      const r = await ctx.executePrivileged(privilegedContracts.readBlobImageJpeg, {
        spaceDir: ctx.spaceDir,
        blobKey: node.blobKey,
      });
      return { dataBase64: r.dataBase64, fromBlob: true };
    } catch {
      /* 原图不可用时回退到客户端字节，下游仍有转码校验兜底 */
    }
  }
  if (clientDataBase64) return { dataBase64: clientDataBase64, fromBlob: false };
  throw new Error("服务端资产存储里找不到这张原图，页面也没能提供图片数据");
}

export type VideoRefFrame = { role: "first" | "last" | "ref"; title: string; path: string; width?: number; height?: number };

async function spawnVideoTask(
  ctx: Ctx,
  nodeId: string,
  prompt: string,
  camera: string,
  duration: number,
  refs: VideoRefFrame[] = [],
  resolution?: string,
): Promise<{ ok: boolean; error?: string }> {
  const first = refs.find((r) => r.role === "first");
  const last = refs.find((r) => r.role === "last");
  const extraRefs = refs.filter((r) => r.role === "ref");
  const dims = (r: VideoRefFrame) => (r.width && r.height ? `（JPEG，${r.width}×${r.height}）` : "（JPEG）");
  const frameInstruction = [
    first
      ? `首帧参考图：《${first.title}》，本地文件 ${first.path}${dims(first)}。必须把这张图作为 media.generate_video 提示词的第一个 image 条目传入（真实参考图输入，不是文字描述），视频从这张图的画面开始动起来，保持主体、构图与画风一致。`
      : "",
    ...extraRefs.map(
      (r, i) =>
        `参考图 ${i + 1}：《${r.title}》，本地文件 ${r.path}${dims(r)}。把这张图也作为 media.generate_video 提示词的 image 条目传入（排在文本条目之前），生成时参考它的主体、场景或风格。`,
    ),
    last
      ? `尾帧参考图：《${last.title}》，本地文件 ${last.path}${dims(last)}。原生视频生成没有独立的尾帧参数：把这张图作为 media.generate_video 提示词的最后一个 image 条目传入，并在文本提示词里明确要求视频结尾过渡到这张图的画面构图。`
      : "",
  ].filter(Boolean);
  const resolutionNote = resolution
    ? `清晰度目标 ${resolution}（原生生成无清晰度参数，作为提示词约束：画面细节丰富、锐利清晰、无模糊无噪点）。`
    : "";
  // 运镜为「无」（默认）或空时不注入任何运镜措辞，让生成服务自由决定镜头
  const cameraClause = camera && camera !== "无" ? `运镜：${camera}。` : "";
  const fullPrompt = `${prompt}。${cameraClause}时长约 ${duration} 秒，电影感画面，主体清晰，动作连贯。${last ? "视频结尾要过渡到第二张参考图的画面构图。" : ""}${resolutionNote}`;
  const message = [
    `为视频生成画布生成一条视频。只生成 1 条视频，不要生成图片，不要做其他事。`,
    refs.length ? `参考图文件已在服务端转码为校验过的基线 JPEG，直接按给出的本地路径作为 image 条目传入，不要转存、不要重新截图、不要改动文件格式或内容。` : "",
    ...frameInstruction,
    `用 media.generate_video 工具，提示词条目按顺序组装：${first ? "先放首帧参考图的 image 条目，" : ""}${extraRefs.length ? `再依次放 ${extraRefs.length} 张参考图的 image 条目，` : ""}${last ? "再放尾帧参考图的 image 条目，" : ""}最后放文本条目，文本原文如下（不要改写、不要翻译）：`,
    `「${fullPrompt}」`,
    `生成成功后，通过本 Space 的 completeVideoNode action 回报结果：nodeId 传 "${nodeId}"，video 字段传 {"$file": "<生成视频文件的 local_path>"}。`,
    `如果生成失败，同样调用 completeVideoNode：nodeId 传 "${nodeId}"，error 字段写明失败原因，不要传 video。`,
  ].join("\n");
  try {
    const result = await ctx.agent.spawnTask(message, {
      expectsAction: "completeVideoNode",
      dedupeKey: `video-${nodeId}-${Date.now()}`,
      allowParallel: true,
    });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "视频生成任务启动失败" };
  }
}

/* ================= 找素材：三路检索 + 插入 ================= */

type MaterialKind = MaterialCandidate["kind"];

function candidateKindOf(node: CanvasNode): MaterialKind | null {
  if (node.type === "image" || node.type === "subject" || node.type === "panorama") return "image";
  if (node.type === "video") return "video";
  if (node.type === "audio") return "audio";
  if (node.type === "text" || node.type === "note" || node.type === "timeline" || node.type === "director") return "text";
  return null;
}

function materialMatchScore(node: CanvasNode, query: string): number {
  const hay = `${node.title}\n${node.text ?? ""}\n${node.prompt ?? ""}\n${node.genInfo ?? ""}\n${node.sourceLabel ?? ""}`.toLowerCase();
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  if (hay.includes(q)) return 100;
  const terms = q.split(/[\s,，。、;；:：/|]+/).filter((t) => t.length >= 2);
  let score = 0;
  for (const term of terms) if (hay.includes(term)) score += 40;
  // 中文无空格：二元组重合率（如「赛博朋克城市」命中「赛博朋克夜景」）
  const cjk = q.replace(/[^\u4e00-\u9fff]/g, "");
  if (cjk.length >= 3) {
    const grams = new Set<string>();
    for (let i = 0; i + 2 <= cjk.length; i++) grams.add(cjk.slice(i, i + 2));
    let hit = 0;
    for (const g of grams) if (hay.includes(g)) hit += 1;
    if (grams.size) score += Math.round((hit / grams.size) * 60);
  }
  return score;
}

async function collectLocalCandidates(
  ctx: Ctx,
  currentProjectId: number,
  currentCanvas: CanvasData,
  query: string,
  kind: MaterialKind | "any",
): Promise<{ candidates: MaterialCandidate[]; libraryHits: number; projectHits: number }> {
  const db = ctx.db<typeof schema>();
  const allProjects = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
  type Scored = { candidate: MaterialCandidate; score: number; dedupeKey: string };
  const library: Scored[] = [];
  const project: Scored[] = [];

  const consider = (
    node: CanvasNode,
    source: MaterialCandidate["source"],
    sourceLabel: string,
    dedupeKey: string,
    pool: Scored[],
  ) => {
    const nodeKind = candidateKindOf(node);
    if (!nodeKind) return;
    if (kind !== "any" && nodeKind !== kind) return;
    const usable = nodeKind === "text" ? Boolean(node.text?.trim() || node.prompt?.trim()) : Boolean(node.blobKey);
    if (!usable) return;
    const score = materialMatchScore(node, query);
    if (score < 30) return;
    pool.push({
      score,
      dedupeKey,
      candidate: {
        id: uid("m"),
        title: node.title.slice(0, 120),
        kind: nodeKind,
        source,
        sourceLabel: sourceLabel.slice(0, 200),
        sourceUrl: node.sourceUrl,
        blobKey: node.blobKey,
        url: node.url,
        contentType: node.contentType,
        text: node.text?.slice(0, 20000),
        prompt: node.prompt?.slice(0, 4000),
      },
    });
  };

  for (const proj of allProjects) {
    const projCanvas = proj.id === currentProjectId ? currentCanvas : parseCanvas(proj.canvasJson);
    const isCurrent = proj.id === currentProjectId;
    for (const node of projCanvas.nodes) {
      const dedupeKey = node.blobKey ?? `${proj.id}:${node.id}`;
      // 路2：当前/其他项目画布节点
      consider(
        node,
        isCurrent ? "project" : "library",
        isCurrent ? "当前画布节点" : `资产库 / 其他项目《${proj.name}》`,
        dedupeKey,
        project,
      );
      // 路1：资产库/历史生成（其他项目的已生成/已上传媒体与文本）
      if (!isCurrent) {
        consider(node, "library", `资产库 / 其他项目《${proj.name}》`, dedupeKey, library);
      }
    }
    if (isCurrent) {
      // 路1：当前项目资产库 = 已生成/已上传媒体汇集 + 工具箱预设里保存的素材
      for (const node of projCanvas.nodes) {
        if (node.blobKey) {
          consider(node, "library", "资产库（当前项目已生成/已上传）", node.blobKey, library);
        }
      }
      for (const preset of projCanvas.presets) {
        for (const node of preset.nodes) {
          consider(node, "library", `资产库 / 预设《${preset.name}》`, node.blobKey ?? `preset:${preset.id}:${node.id}`, library);
        }
      }
    }
  }

  const byScore = (a: Scored, b: Scored) => b.score - a.score;
  library.sort(byScore);
  project.sort(byScore);
  const seen = new Set<string>();
  const merged: MaterialCandidate[] = [];
  // 当前画布节点优先保留 project 标注，其余按分数合并去重
  for (const item of [...library, ...project].sort(byScore)) {
    if (seen.has(item.dedupeKey)) continue;
    seen.add(item.dedupeKey);
    merged.push(item.candidate);
  }
  // 刷新本地候选的 blob URL
  await Promise.all(
    merged.map(async (c) => {
      if (c.blobKey) {
        try { c.url = await ctx.blobs.getUrl(c.blobKey); } catch { /* 保留旧 url */ }
      }
    }),
  );
  return { candidates: merged, libraryHits: library.length, projectHits: project.length };
}

function insertCandidatesIntoCanvas(
  canvas: CanvasData,
  candidates: MaterialCandidate[],
): { inserted: CanvasNode[]; skipped: number; originX: number; originY: number } {
  const maxX = canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
  const originX = canvas.nodes.length ? maxX + 80 : 80;
  const originY = 80;
  const inserted: CanvasNode[] = [];
  let skipped = 0;
  let slot = 0;
  for (const candidate of candidates) {
    if (candidate.insertedNodeId && canvas.nodes.some((n) => n.id === candidate.insertedNodeId)) {
      skipped += 1;
      continue;
    }
    const col = Math.floor(slot / 3);
    const row = slot % 3;
    slot += 1;
    const node: CanvasNode = {
      id: uid("n"),
      type: candidate.kind,
      x: originX + col * 380,
      y: originY + row * 440,
      w: candidate.kind === "text" ? 340 : 320,
      title: candidate.title,
      text: candidate.text,
      prompt: candidate.prompt ?? (candidate.kind === "image" ? "" : undefined),
      blobKey: candidate.blobKey,
      url: candidate.url,
      contentType: candidate.contentType,
      status: "idle",
      ratio: "landscape",
      camera: "无",
      duration: 10,
      sourceUrl: candidate.sourceUrl,
      sourceLabel: candidate.sourceLabel,
      genInfo: candidate.source === "web"
        ? `网络素材，已下载转存到本空间；来源：${candidate.sourceLabel}${candidate.sourceUrl ? `（${candidate.sourceUrl}）` : ""}，版权以来源页面为准`
        : `素材来源：${candidate.sourceLabel}`,
    };
    canvas.nodes.push(node);
    candidate.insertedNodeId = node.id;
    inserted.push(node);
  }
  return { inserted, skipped, originX, originY };
}

const CN_NUMBERS: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};
function parseCountToken(token: string | undefined): number | null {
  if (!token) return null;
  if (/^\d+$/.test(token)) return Number(token);
  return CN_NUMBERS[token] ?? null;
}

const KIND_LABEL: Record<MaterialKind, string> = { image: "图片", video: "视频", audio: "音频", text: "文本" };

async function handleMaterialMessage(
  ctx: Ctx,
  args: { message: string; sessionId: string; skillIds: string[] },
  projectId: number,
  canvas: CanvasData,
): Promise<{ reply: string } | null> {
  const msg = args.message.trim();
  const db = ctx.db<typeof schema>();
  const finish = async (reply: string, usageLabel: string) => {
    await writeCanvas(ctx, projectId, canvas);
    await db.insert(schema.chatMessages).values([
      { role: "user", content: args.message, sessionId: args.sessionId },
      { role: "assistant", content: reply, sessionId: args.sessionId },
    ]);
    await logUsage(ctx, "agent", usageLabel, COSTS.agent);
    ctx.invalidateQueries();
    return { reply };
  };

  const existing = canvas.materialCandidates;
  const insertAll = /(都放上去|全部放上去|全放上去|都插入|全部插入|都放到画布|全部放到画布|都放进画布)/.test(msg);
  const firstN = parseCountToken(msg.match(/前\s*(\d+|[一二两三四五六七八九十])\s*[张个条段][^，。]{0,8}(放|插入)/)?.[1]);
  const nth = parseCountToken(msg.match(/第\s*(\d+|[一二两三四五六七八九十])\s*[张个条段][^，。]{0,8}(放|插入)/)?.[1]);
  const genericPut = /(放上去|放到画布|插入画布|放进画布)/.test(msg) && !/(找|搜)/.test(msg);
  const isInsertFollowup = insertAll || firstN !== null || nth !== null || (genericPut && existing.length > 0);

  if (isInsertFollowup) {
    if (existing.length === 0) {
      return finish("现在还没有素材候选。先说「帮我找一些 XX 素材」，我检索资产库、项目节点和网络图片后列出候选，你再点选或说「都放上去」。", "Agent：插入素材（无候选）");
    }
    const selected = firstN !== null
      ? existing.slice(0, firstN)
      : nth !== null
        ? existing.slice(nth - 1, nth)
        : existing;
    if (selected.length === 0) {
      return finish(`候选只有 ${existing.length} 个，没有第 ${nth} 个。可以说「都放上去」或点选下方候选卡片插入。`, "Agent：插入素材（序号超出）");
    }
    const { inserted, skipped, originX, originY } = insertCandidatesIntoCanvas(canvas, selected);
    const reply = inserted.length
      ? `已把 ${inserted.length} 个素材放到画布右侧新区域（x≈${originX}，y≈${originY} 起排布，不与已有节点重叠）：${inserted.map((n) => `《${n.title}》`).join("、")}。${skipped ? `另有 ${skipped} 个之前已在画布上，未重复插入。` : ""}图片节点可拖线图生视频、作参考生成，视频节点可框选合成。`
      : "这些素材之前已经放到画布上了，没有重复插入。";
    return finish(reply, `Agent：插入素材 ${inserted.length} 个`);
  }

  const slash = msg.match(/\/找素材\s*(.*)/);
  const hasFindVerb = /(找|搜|搜索|查找|检索)/.test(msg);
  const hasMaterialNoun = /(素材|参考图|图片|照片|视频|音频|音乐|文本|文案|图)/.test(msg);
  const skillActive = args.skillIds.includes("builtin-materials");
  const isFind = Boolean(slash) || (hasFindVerb && hasMaterialNoun) || skillActive;
  if (!isFind) return null;

  // 参数解析：推理提取关键词/数量/类型，失败时正则兜底
  const countToken = msg.match(/(\d+|[一二两三四五六七八九十])\s*[张个条段]/)?.[1];
  const regexCount = parseCountToken(countToken);
  const putPhrase = /(放到画布|放上去|插入|放进画布|直接放)/.test(msg);
  const regexKind: MaterialKind | "any" = /视频/.test(msg)
    ? "video"
    : /(音频|音乐|配乐)/.test(msg)
      ? "audio"
      : /(文本|文案|剧本素材)/.test(msg)
        ? "text"
        : /(图片|照片|参考图|图)/.test(msg)
          ? "image"
          : "any";
  let query = (slash?.[1] ?? msg)
    .replace(/从我的资产库|从资产库|我的资产库|资产库|素材库|帮我|请|给我|找一下|找|搜一下|搜索|查找|检索|一些|几张|几个|素材|参考图|图片|照片|放到画布上?|放上去|插入画布|直接/g, " ")
    .replace(/(\d+|[一二两三四五六七八九十])\s*[张个条段]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/的$/, "");
  let kind: MaterialKind | "any" = regexKind;
  let parsedCount: number | null = regexCount;
  let sourcePref: "all" | "local" | "web" = /(我的资产|资产库|素材库|历史生成|之前生成|已有|现有的)/.test(msg)
    ? "local"
    : /(网上|网络|公开|联网)/.test(msg)
      ? "web"
      : "all";
  // 正则已提取出干净关键词时跳过推理解析，给网络下载留出请求时间预算
  const regexQueryClean = query.length >= 2 && query.length <= 14 && !/(帮我|找|搜|素材|画布|适合|想要|需要|资产库|从我)/.test(query);
  try {
    if (regexQueryClean) throw new Error("skip inference parse");
    const parsed = await ctx.inference.complete(
      `用户对视频画布 Agent 说：「${msg}」\n提取找素材参数：query 只留素材关键词本身（如「赛博朋克城市」），不要带数量、类型词和「放到画布」；count 是用户明确说的数量，没说给 null；kind 是要找的素材类型，没明确给 any；sourcePref：用户限定我的资产/已有素材给 local，限定网上/网络给 web，否则 all。`,
      {
        schema: z.object({
          query: z.string(),
          count: z.number().int().nullable(),
          kind: z.enum(["image", "video", "audio", "text", "any"]),
          sourcePref: z.enum(["all", "local", "web"]),
        }),
        system: "你只做参数提取，不创作内容。",
        timeout_secs: 60,
      },
    );
    if (parsed.query.trim()) query = parsed.query.trim().slice(0, 80);
    if (parsed.count !== null) parsedCount = parsed.count;
    if (parsed.kind !== "any") kind = parsed.kind;
    if (sourcePref === "all") sourcePref = parsed.sourcePref;
  } catch {
    /* 正则兜底 */
  }
  if (!query) {
    return finish("想找什么素材？给我一个关键词就行，比如「帮我找 3 张赛博朋克城市的图片素材放到画布」，或用「/找素材 关键词」。", "Agent：找素材（缺关键词）");
  }
  const count = Math.min(8, Math.max(1, parsedCount ?? 4));
  const directInsert = parsedCount !== null && putPhrase;

  const local = sourcePref === "web"
    ? { candidates: [] as MaterialCandidate[], libraryHits: 0, projectHits: 0 }
    : await collectLocalCandidates(ctx, projectId, canvas, query, kind);

  const webCandidates: MaterialCandidate[] = [];
  let webError = "";
  if (sourcePref !== "local" && (kind === "image" || kind === "any")) {
    try {
      const found = await ctx.executePrivileged(privilegedContracts.searchWebImages, {
        spaceDir: ctx.spaceDir,
        query,
        count: Math.min(8, directInsert ? count + 2 : Math.max(count, 6)),
      });
      for (const item of found.items) {
        const key = `materials/${uid("web")}.jpg`;
        await ctx.blobs.put(key, base64ToBytes(item.dataBase64), { contentType: item.contentType });
        const url = await ctx.blobs.getUrl(key);
        let host = "";
        try { host = new URL(item.sourceUrl).hostname; } catch { host = ""; }
        webCandidates.push({
          id: uid("m"),
          title: item.title.slice(0, 120),
          kind: "image",
          source: "web",
          sourceLabel: `网络图片${host ? ` · ${host}` : ""}`,
          sourceUrl: item.sourceUrl.slice(0, 1000),
          blobKey: key,
          url,
          contentType: item.contentType,
          text: item.description.slice(0, 2000),
        });
      }
      if (found.error && webCandidates.length === 0) webError = found.error;
    } catch (e) {
      webError = `网络搜图失败：${e instanceof Error ? e.message.slice(0, 200) : "未知错误"}`;
    }
  }

  const webFirst = sourcePref === "all" && (kind === "image" || kind === "any");
  const ordered = webFirst
    ? [...webCandidates, ...local.candidates]
    : [...local.candidates, ...webCandidates];
  const candidates = ordered.slice(0, Math.max(count, Math.min(9, ordered.length)));
  canvas.materialCandidates = candidates;
  canvas.materialQuery = query;

  const routeSummary = `资产库命中 ${local.libraryHits}、项目节点命中 ${local.projectHits}、网络图片 ${webCandidates.length} 张${webError ? `（${webError}）` : ""}${kind !== "image" && kind !== "any" ? "（网络一路只搜图片，视频/音频/文本从资产库与项目节点找）" : ""}`;
  if (candidates.length === 0) {
    return finish(
      `按「${query}」找了一圈：${routeSummary}，没有可用的候选。换个关键词再试，或先生成/上传一些素材进资产库。我不会用生成图冒充搜索结果。`,
      `Agent：找素材「${query.slice(0, 30)}」无结果`,
    );
  }
  const list = candidates
    .map((c, i) => `${i + 1}. 《${c.title}》[${KIND_LABEL[c.kind]} · ${c.sourceLabel}]${c.sourceUrl ? ` 来源：${c.sourceUrl}` : ""}`)
    .join("\n");
  let tail: string;
  if (directInsert) {
    const { inserted, originX, originY } = insertCandidatesIntoCanvas(canvas, candidates.slice(0, count));
    tail = `已按你说的把前 ${inserted.length} 个直接放到画布右侧新区域（x≈${originX}，y≈${originY} 起排布，不与已有节点重叠）：${inserted.map((n) => `《${n.title}》`).join("、")}。网络图片已下载转存到本空间并在节点上标注来源，可拖线图生视频或作参考生成；其余候选在下方卡片里可继续点选插入。`;
  } else {
    tail = "候选卡片在下方：点选几张插入，或回复「都放上去」「前3张放上去」。网络图片插入时会标注来源页面，版权以来源页面为准。";
  }
  return finish(
    `已按「${query}」找素材：${routeSummary}。候选 ${candidates.length} 个：\n${list}\n${tail}`,
    `Agent：找素材「${query.slice(0, 30)}」候选 ${candidates.length} 个`,
  );
}

/* ================= Agent 直接生图：确定性意图识别 + 直达生成链 =================
   背景：用户说「生成一个老人的三视图」时，旧链路完全依赖规划模型返回 add_image，
   模型只回文本节点/方案说明时就「生成不出来」，且失败不落对话、界面无限转圈。
   现在：明确生图意图走直达链（扩写提示词 → 建图片节点 → 真实生图 → 结果落对话），
   规划链另有兜底（见 agentChat）。 */

// 明确生图意图：有生成类动词 + 图片类名词，且不是找素材/生视频/写文本
function detectImageGenIntent(msg: string): boolean {
  if (/(找|搜|搜索|查找|检索|下载)/.test(msg)) return false;
  if (/(剧本|文案|脚本|分镜脚本|故事)/.test(msg) && !/(图|图片|三视图|四视图|海报|插画)/.test(msg)) return false;
  const verb = /(生成|画|绘制|做|制作|创建|出)/.test(msg);
  const noun = /(三视图|四视图|设定图|角色图|图片|图像|海报|插画|照片|头像|壁纸|封面图|参考图|立绘|原画|图)/.test(msg);
  if (/视频/.test(msg) && !noun) return false;
  return verb && noun;
}

function isTurnaroundRequest(msg: string): boolean {
  return /(三视图|四视图|设定图|角色设定|turnaround)/i.test(msg);
}

// 把用户原话扩写成英文生图提示词；推理失败时用本地兜底提示词，绝不因此放弃生成。
// 三视图时：扩写只负责角色外观，版式段一律由 enforceTurnaroundTemplate 在
// 返回前逐字注入最终提示词（扩写模型写没写、写成什么样都不影响版式段在场）。
// state 给定时把当前项目主体/角色设定带入扩写，用户省略主语时继承名单设定。
async function expandImagePrompt(
  ctx: Ctx,
  message: string,
  state?: SessionProjectState,
): Promise<{ title: string; prompt: string }> {
  const turnaround = isTurnaroundRequest(message);
  const fallbackTitle = message.replace(/^(帮我|请)?(生成|画|绘制|做|制作|创建)/, "").replace(/^[一个张幅]+/, "").trim().slice(0, 24) || "图片";
  const fallbackPrompt = turnaround
    ? `Character reference sheet (three-view / turnaround) based on this request: "${message}". Style follows the character described in the request (anime or photorealistic as described; if unspecified, infer from the character description).`
    : `A detailed, high-quality image based on this request: "${message}". Clear main subject, coherent composition, rich detail, no text, no watermark.`;
  const matchedChar = state?.characters.find((c) => c.name && message.includes(c.name));
  const stateHint = state && (state.subjectKind || matchedChar)
    ? `\n当前项目状态：主体类型=${state.subjectKind || "未定"}${state.theme ? `，主题=${state.theme}` : ""}${matchedChar ? `；本次要画的角色是名单里的「${matchedChar.name}」${matchedChar.species ? `（${matchedChar.species}）` : ""}，设定：${matchedChar.description || "按名称与物种画"}。prompt 必须严格按这份设定画，主体类型与项目一致（主体是宠物就画宠物，绝不画成人类）` : "；扩写必须继承这个主体类型，不要把宠物写成人类、也不要把人物写成宠物"}。`
    : "";
  try {
    const out = await ctx.inference.complete(
      `用户对视频画布 Agent 说：「${message}」${stateHint}\n把这条生图需求扩写成：title（简短中文标题，概括画面主体，10 字内）和 prompt（详细英文生图提示词：主体外观细节、服装、场景、光线、构图、风格、画质词，结尾带 no text, no watermark）。${turnaround ? "这是角色三视图/设定图需求：prompt 只写角色外观与风格，版式由系统另行注入，不要在 prompt 里改写或省略系统版式段。" : ""}`,
      {
        schema: z.object({ title: z.string(), prompt: z.string() }),
        system: "你只做生图提示词扩写，不解释、不闲聊。",
        timeout_secs: 45,
      },
    );
    const prompt = out.prompt.trim();
    if (prompt.length >= 20) {
      const base = prompt.slice(0, 2000);
      return {
        title: out.title.trim().slice(0, 30) || fallbackTitle,
        prompt: turnaround ? enforceTurnaroundTemplate(base, state?.subjectKind) : base,
      };
    }
  } catch {
    /* 推理失败用兜底提示词继续生成 */
  }
  return {
    title: fallbackTitle,
    prompt: turnaround ? enforceTurnaroundTemplate(fallbackPrompt, state?.subjectKind) : fallbackPrompt,
  };
}

// 直达生成：建图片节点 → 真实生图 → 成功/失败都写入节点状态与对话，返回 reply
async function runDirectImageGeneration(
  ctx: Ctx,
  args: { message: string; sessionId: string },
  projectId: number,
  canvas: CanvasData,
): Promise<{ reply: string }> {
  const db = ctx.db<typeof schema>();
  const sessionState = getSessionState(canvas, args.sessionId);
  const { title, prompt } = await expandImagePrompt(ctx, args.message, sessionState);
  // 直达链同样先查重：同名/同角色资产已存在就复用——已有图直接引用，
  // 只有占位节点时把生成补到原节点上，不再新建第二个同名资产。
  const redoIntent = /(重新生成|重新做|重做|换一版|再做一版|新版本|另做一版)/.test(args.message);
  const existing = redoIntent ? null : findReusableNode(canvas, "image", title, {});
  if (existing) {
    await db.insert(schema.chatMessages).values([
      { role: "user", content: args.message, sessionId: args.sessionId },
    ]);
    await logUsage(ctx, "agent", `Agent 直达生图（复用已有）：${args.message.slice(0, 40)}`, COSTS.agent);
    if (existing.blobKey) {
      const reply = `《${existing.title}》已经在画布上了，这次没有重复生成。点图片节点可以查看、下载，或从节点右侧「+」拖线继续图生视频、作参考生成；想换一版的话说「重新做一版」我再新建。`;
      await db.insert(schema.chatMessages).values([
        { role: "assistant", content: reply, sessionId: args.sessionId },
      ]);
      ctx.invalidateQueries();
      return { reply };
    }
    let reply: string;
    try {
      const media = await ctx.tool.generate_media(existing.prompt || prompt, { orientation: "landscape" });
      await mutateCanvas(ctx, (c) => {
        const target = c.nodes.find((n) => n.id === existing.id);
        if (target) {
          target.blobKey = media.blobKey;
          target.url = media.url;
          target.contentType = media.contentType;
          target.status = "idle";
          target.error = undefined;
        }
      });
      await logUsage(ctx, "image", `生图：${(existing.prompt || prompt).slice(0, 40)}`, COSTS.image);
      reply = `已在原节点《${existing.title}》上完成生成（没有新建重复节点），点图片节点可以查看、下载，或拖线继续生成视频。`;
    } catch (e) {
      const message = e instanceof Error ? e.message : "生图失败";
      await mutateCanvas(ctx, (c) => {
        const target = c.nodes.find((n) => n.id === existing.id);
        if (target) {
          target.status = "error";
          target.error = message.slice(0, 300);
        }
      });
      reply = `这次生图失败了：${message.slice(0, 200)}。失败标在原节点《${existing.title}》上，可以点节点里的重新生成，或点下方「重试上一条」。`;
    }
    await db.insert(schema.chatMessages).values([
      { role: "assistant", content: reply, sessionId: args.sessionId },
    ]);
    ctx.invalidateQueries();
    return { reply };
  }
  const maxX = canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
  const node: CanvasNode = {
    id: uid("n"),
    type: "image",
    x: canvas.nodes.length ? maxX + 80 : 80,
    y: 80,
    w: 320,
    title,
    prompt,
    status: "generating",
    ratio: "landscape",
    camera: "无",
    duration: 10,
  };
  canvas.nodes.push(node);
  await writeCanvas(ctx, projectId, canvas);
  await db.insert(schema.chatMessages).values([
    { role: "user", content: args.message, sessionId: args.sessionId },
  ]);
  await logUsage(ctx, "agent", `Agent 直达生图：${args.message.slice(0, 40)}`, COSTS.agent);
  let reply: string;
  try {
    const media = await ctx.tool.generate_media(prompt, { orientation: "landscape" });
    await mutateCanvas(ctx, (c) => {
      const target = c.nodes.find((n) => n.id === node.id);
      if (target) {
        target.blobKey = media.blobKey;
        target.url = media.url;
        target.contentType = media.contentType;
        target.status = "idle";
        target.error = undefined;
      }
      // 生成结果回写项目状态：名单里的角色从此算「已有资产」
      const st = getSessionState(c, args.sessionId);
      if (st) { linkStateAssets(c, st); st.updatedAt = Date.now(); }
    });
    await logUsage(ctx, "image", `生图：${prompt.slice(0, 40)}`, COSTS.image);
    reply = `已生成《${title}》并放到画布上了${isTurnaroundRequest(args.message) ? "（三视图四联版式：左侧大近景 + 正面、侧面、背面全身，同一角色；实际传入的生图提示词已逐字包含版式模板，节点 genInfo 里可核对）" : ""}。点图片节点可以查看、下载，或从节点右侧「+」拖线继续图生视频、作参考生成。`;
  } catch (e) {
    const message = e instanceof Error ? e.message : "生图失败";
    await mutateCanvas(ctx, (c) => {
      const target = c.nodes.find((n) => n.id === node.id);
      if (target) {
        target.status = "error";
        target.error = message.slice(0, 300);
      }
    });
    reply = `这次生图失败了：${message.slice(0, 200)}。图片节点《${title}》已建在画布上并标出了错误，你可以点节点里的重新生成，或点下方「重试上一条」再发一次。`;
  }
  await db.insert(schema.chatMessages).values([
    { role: "assistant", content: reply, sessionId: args.sessionId },
  ]);
  ctx.invalidateQueries();
  return { reply };
}

/* ============ 按角色名单补齐全部资产（确定性链） ============
   用户说「要生成所有的动物，只有一个吗」时，旧行为只补 1–2 张就让用户反复
   说「继续」。现在：读会话项目状态的角色名单，逐个核对已有资产（必须有
   对应具体角色名的成片，泛用图不算），缺几个就在本轮逐张顺序生成几个，
   每张落画布后立即回写状态，最后一并汇报进度；失败的点名说明，不冒充完成。 */
async function runAllCharacterAssets(
  ctx: Ctx,
  args: { message: string; sessionId: string },
  projectId: number,
  canvas: CanvasData,
): Promise<{ reply: string } | null> {
  const st = getSessionState(canvas, args.sessionId);
  if (!st || !st.characters.length) return null;
  const db = ctx.db<typeof schema>();
  const total = st.characters.length;
  const missing = missingStateCharacters(canvas, st);
  const haveCount = total - missing.length;
  await db.insert(schema.chatMessages).values([
    { role: "user", content: args.message, sessionId: args.sessionId },
  ]);
  await logUsage(ctx, "agent", `Agent 按名单补齐资产：缺 ${missing.length}/${total}`, COSTS.agent);
  if (!missing.length) {
    const reply = `按当前剧本的角色名单核对过了：${total} 个角色（${st.characters.map((c) => c.name).join("、")}）都已经有各自的资产图了，这次没有重复生成。点对应的图片节点可以查看、下载或拖线继续生成视频。`;
    await db.insert(schema.chatMessages).values([
      { role: "assistant", content: reply, sessionId: args.sessionId },
    ]);
    ctx.invalidateQueries();
    return { reply };
  }
  const isPet = /宠物|动物/.test(st.subjectKind);
  const doneNames: string[] = [];
  const failedNames: string[] = [];
  let cursorX = canvas.nodes.length ? canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0) + 80 : 80;
  let cursorY = 80;
  for (const ch of missing.slice(0, 10)) {
    const title = `${ch.name}三视图`;
    const existingNode = ch.assetNodeId ? canvas.nodes.find((n) => n.id === ch.assetNodeId) : undefined;
    const node: CanvasNode = existingNode ?? {
      id: uid("n"),
      type: "image",
      x: cursorX,
      y: cursorY,
      w: 320,
      title,
      status: "generating",
      ratio: "landscape",
      camera: "无",
      duration: 10,
    };
    if (!existingNode) {
      canvas.nodes.push(node);
      cursorY += 440;
      if (cursorY > 960) { cursorY = 80; cursorX += 400; }
    } else {
      node.status = "generating";
      node.error = undefined;
    }
    const subjectLine = `Character reference sheet for ${ch.name}${ch.species ? `, a ${ch.species}` : ""}${isPet ? " (a pet animal character, not a human)" : ""}. ${ch.description || ""}`.trim();
    const prompt = enforceTurnaroundTemplate(
      `${subjectLine} Style follows the project theme${st.theme ? ` (${st.theme})` : ""}; consistent character design, no text, no watermark.`,
      st.subjectKind,
    );
    node.prompt = prompt;
    node.genInfo = "三视图版式模板已逐字注入实际生成提示词（左侧约1/3宽大近景+正面/侧面/背面全身）；按角色名单补齐生成";
    await writeCanvas(ctx, projectId, canvas);
    try {
      const media = await ctx.tool.generate_media(prompt, { orientation: "landscape" });
      node.blobKey = media.blobKey;
      node.url = media.url;
      node.contentType = media.contentType;
      node.status = "idle";
      node.error = undefined;
      ch.assetNodeId = node.id;
      ch.assetTitle = node.title;
      st.stage = "资产";
      st.updatedAt = Date.now();
      doneNames.push(ch.name);
      await logUsage(ctx, "image", `生图（名单补齐）：${ch.name}三视图`, COSTS.image);
    } catch (e) {
      const message = e instanceof Error ? e.message : "生图失败";
      node.status = "error";
      node.error = message.slice(0, 300);
      failedNames.push(`${ch.name}（${message.slice(0, 80)}）`);
    }
    // 每张生成完立即落库：中途失败/超时也不丢已完成的进度与状态
    await writeCanvas(ctx, projectId, canvas);
  }
  const reply = [
    `按角色名单（共 ${total} 个角色）核对：之前已有 ${haveCount} 个，本轮补生成 ${doneNames.length} 个${doneNames.length ? `：${doneNames.map((n) => `《${n}三视图》`).join("、")}` : ""}，都已落到画布上，每张都是左侧大近景 + 正面、侧面、背面全身的四联三视图（实际提示词含版式模板，可在节点 genInfo 核对）。`,
    failedNames.length ? `有 ${failedNames.length} 个没生成成功：${failedNames.join("；")}。失败节点已在画布上标出错误，说「继续」我只补这几个，不重做已完成的。` : "",
    missing.length > 10 ? `名单里还有 ${missing.length - 10} 个没排上（单轮上限 10 张），说「继续」我接着补齐。` : "",
    !failedNames.length && missing.length <= 10 ? `现在 ${total} 个角色的资产已经齐了。` : "",
  ].filter(Boolean).join("\n");
  await db.insert(schema.chatMessages).values([
    { role: "assistant", content: reply, sessionId: args.sessionId },
  ]);
  ctx.invalidateQueries();
  return { reply };
}

/* ============ 生图落节点（generateImage action 与 Agent @ 引用生图链共用） ============
   参考图真实参与：原生生图只接受文本，参考图先经视觉模型逐张分析，描述按
   @ 编号对应关系并入最终提示词；参考图字节首选服务端原图（resolveRefImageJpeg）。 */
async function generateImageIntoNode(
  ctx: Ctx,
  nodeId: string,
  prompt: string,
  opts: {
    promptDisplay?: string;
    orientation: "landscape" | "portrait" | "square";
    refImages: { nodeId: string; title: string; label: string; dataBase64: string }[];
  },
): Promise<{ ok: boolean; error?: string; genInfo?: string }> {
  const project = await loadProject(ctx);
  const canvas0 = parseCanvas(project.canvasJson);
  // 三视图硬约束在这一层兜底：节点是三视图/设定图类时，最终提示词逐字注入
  // 统一版式模板（节点面板重生成、@ 引用生图、规划链带参考生图都经这里）。
  const targetNode0 = canvas0.nodes.find((n) => n.id === nodeId);
  const turnaroundNode = targetNode0 ? isTurnaroundLike(targetNode0.title, prompt) : false;
  const effectivePrompt = turnaroundNode ? enforceTurnaroundTemplate(prompt) : prompt;
  await mutateCanvas(ctx, (canvas) => {
    const node = canvas.nodes.find((n) => n.id === nodeId);
    if (node) {
      node.status = "generating";
      node.prompt = (opts.promptDisplay ?? effectivePrompt).slice(0, 4000);
      node.error = undefined;
      node.errorAt = undefined;
    }
  });
  try {
    let finalPrompt = effectivePrompt;
    let genInfo: string | undefined;
    if (opts.refImages.length) {
      // 参考图先统一转码为已校验的基线 JPEG 再喂视觉模型：字节与声明的
      // mimeType 不一致会被解码端拒绝（见 .4 轮定位）。
      const normalizedRefs: { title: string; label: string; dataBase64: string }[] = [];
      for (const ref of opts.refImages) {
        try {
          const refNode = canvas0.nodes.find((n) => n.id === ref.nodeId);
          const resolved = await resolveRefImageJpeg(ctx, refNode, ref.dataBase64);
          if (resolved.fromBlob) {
            normalizedRefs.push({ title: ref.title, label: ref.label, dataBase64: resolved.dataBase64 });
          } else {
            const n = await ctx.executePrivileged(privilegedContracts.normalizeImage, {
              spaceDir: ctx.spaceDir,
              dataBase64: resolved.dataBase64,
            });
            normalizedRefs.push({ title: ref.title, label: ref.label, dataBase64: n.dataBase64 });
          }
        } catch (e) {
          throw new Error(`参考图《${ref.title}》无法使用：${e instanceof Error ? e.message : "图片校验失败"}。请重新生成或更换这张图后再试（这不是提示词的问题）`);
        }
      }
      const vision = await ctx.inference.complete(
        "逐张分析这些参考图，按输入顺序为每张图输出一段英文画面描述（主体外观、服装/道具、场景、构图、光线、风格），每张一段，与输入一一对应，不要合并、不要解释过程。",
        {
          schema: z.object({ descriptions: z.array(z.string().max(1200)).min(1) }),
          images: normalizedRefs.map((ref, i) => ({
            dataBase64: ref.dataBase64,
            mimeType: "image/jpeg" as const,
            filename: `${ref.title}.jpg`,
            caption: `参考图${i + 1}（@${ref.label}《${ref.title}》）`,
          })),
          timeout_secs: 120,
        },
      );
      const lines = opts.refImages.map((ref, i) => {
        const desc = (vision.descriptions[i] ?? vision.descriptions[0] ?? "").trim();
        return `Reference image ${i + 1} (@${ref.label} "${ref.title}"): ${desc}`;
      });
      finalPrompt = [effectivePrompt, ...lines].join("\n").slice(0, 6000);
      genInfo = `@参考已按编号参与生成：${opts.refImages.map((r, i) => `参考图${i + 1}=@${r.label}《${r.title}》`).join("、")}（原生生图为文本驱动，参考图经视觉分析后以描述形式并入提示词）`;
    }
    if (turnaroundNode) {
      genInfo = `${genInfo ? `${genInfo}；` : ""}三视图版式模板已逐字注入实际生成提示词（左侧约1/3宽大近景+正面/侧面/背面全身）`;
    }
    const media = await ctx.tool.generate_media(finalPrompt, { orientation: opts.orientation });
    await mutateCanvas(ctx, (canvas) => {
      const node = canvas.nodes.find((n) => n.id === nodeId);
      if (node) {
        node.blobKey = media.blobKey;
        node.url = media.url;
        node.contentType = media.contentType;
        node.status = "idle";
        node.error = undefined;
        node.errorAt = undefined;
        if (genInfo) node.genInfo = genInfo.slice(0, 600);
      }
    });
    await logUsage(ctx, "image", `生图：${prompt.slice(0, 40)}`, COSTS.image);
    ctx.invalidateQueries();
    return { ok: true, genInfo };
  } catch (e) {
    const message = e instanceof Error ? e.message : "生图失败";
    await mutateCanvas(ctx, (canvas) => {
      const node = canvas.nodes.find((n) => n.id === nodeId);
      if (node) {
        node.status = "error";
        node.error = message.slice(0, 300);
        node.errorAt = Date.now();
      }
    });
    return { ok: false, error: message };
  }
}

/* ================= Agent 输入框 @ 引用：解析、意图与确定性生成链 =================
   背景：用户在 Agent 输入框 @《奥特曼三视图》 @《怪兽三视图》要求生成打架视频，
   旧链路把引用标题里的「三视图」当成生图意图，重新生成了一张三视图图，
   既没生成视频、被 @ 的节点也没连线到新节点。现在：
   - @《标题》是参考输入：优先按客户端选择器绑定的节点 id 解析（同名靠 id
     区分），其次按标题精确匹配；解析不到在对话里明确提示，不装作引用了。
   - 意图识别在剥离 @ 标记后的文本上做：引用标题里的关键词（「三视图」等）
     不能劫持意图；含 @引用 + 生成…视频 → 视频链，+ 生图 → 生图链。
   - 新节点建好后，所有被 @ 节点自动连线（上游→新节点）作参考输入；
     生成时图片按 @ 顺序作真实参考图传入（服务端原图通道），@视频抽关键
     帧、@音频仅文字说明、@文本拼入上下文，与节点面板的 @ 规则一致。 */

type AgentMentionKind = "image" | "video" | "audio" | "text";
type AgentMention = { node: CanvasNode; kind: AgentMentionKind };

function agentMentionKind(node: CanvasNode): AgentMentionKind | null {
  if (node.type === "image" || node.type === "subject" || node.type === "panorama") return "image";
  if (node.type === "video") return "video";
  if (node.type === "audio") return "audio";
  if (node.type === "text" || node.type === "note" || node.type === "timeline" || node.type === "director") return "text";
  return null;
}

function resolveAgentMentions(
  canvas: CanvasData,
  message: string,
  bindings: { id: string; title: string }[],
): { mentions: AgentMention[]; unresolved: string[] } {
  const titles: string[] = [];
  for (const m of message.matchAll(/@《([^》]{1,120})》/g)) titles.push((m[1] ?? "").trim());
  const usedBindings = new Set<string>();
  const usedNodes = new Set<string>();
  const mentions: AgentMention[] = [];
  const unresolved: string[] = [];
  for (const title of titles) {
    if (!title) continue;
    let node: CanvasNode | undefined;
    const binding = bindings.find((b) => b.title === title && !usedBindings.has(b.id));
    if (binding) {
      usedBindings.add(binding.id);
      node = canvas.nodes.find((n) => n.id === binding.id);
    }
    if (!node) {
      node =
        canvas.nodes.find((n) => n.title === title && !usedNodes.has(n.id)) ??
        canvas.nodes.find((n) => n.title === title);
    }
    const kind = node ? agentMentionKind(node) : null;
    if (!node || !kind) {
      if (!unresolved.includes(title)) unresolved.push(title);
      continue;
    }
    if (usedNodes.has(node.id)) continue;
    usedNodes.add(node.id);
    mentions.push({ node, kind });
  }
  return { mentions, unresolved };
}

function stripMentionTokens(msg: string): string {
  return msg.replace(/@《[^》]{1,120}》/g, " ").replace(/\s+/g, " ").trim();
}

// 生视频意图（在剥离 @ 标记后的文本上判断，引用标题不参与）
function detectVideoGenIntent(msg: string): boolean {
  if (/(找|搜|搜索|查找|检索|下载)/.test(msg)) return false;
  return /(生成|做|制作|创建|拍|出)/.test(msg) && /视频/.test(msg);
}

// 长视频意图：总时长超过单条上限（约 10 秒）、需要多片段拼接成片的需求，
// 自动激活 video-long-form 长视频 Skill（用户也可手动勾选）。解析总时长并
// 换算条数/批次：单条约 10 秒、每条用户消息最多 6 条（单批约 60 秒），
// 超过必须分批、等用户说「继续」再做下一批，不能用后台/定时绕过。
function parseDurationSeconds(msg: string): number | null {
  const cn: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (/半分钟/.test(msg)) return 30;
  let m = msg.match(/(\d+)\s*分钟/);
  if (m) return Number(m[1]) * 60;
  m = msg.match(/([一二两三四五六七八九十])\s*分钟/);
  if (m) return (cn[m[1] ?? "一"] ?? 1) * 60;
  m = msg.match(/(\d+)\s*秒/);
  if (m) return Number(m[1]);
  return null;
}

function detectLongVideoIntent(msg: string): { active: boolean; totalSeconds: number | null; clips: number; batches: number } {
  const createVerb = /(做|生成|拍|制作|来一|搞一|整一)/.test(msg);
  const secs = parseDurationSeconds(msg);
  const keyword = /(长视频|长片|多片段|分段生成|拼接成片|拼成完整视频|多幕)/.test(msg);
  const longByDuration = secs !== null && secs > 10 && /(视频|短片|片子)/.test(msg) && createVerb;
  const active = longByDuration || (keyword && createVerb);
  const totalSeconds = active ? secs : null;
  const clips = totalSeconds ? Math.ceil(totalSeconds / 10) : 0;
  const batches = clips ? Math.ceil(clips / 6) : 0;
  return { active, totalSeconds, clips, batches };
}

// 长视频 Skill 激活时确定性拼到回执最前面的说明：限制与批次换算不依赖
// 规划模型是否记得写，保证用户第一眼看到口径与本批范围。
function longVideoHeader(lv: { totalSeconds: number | null; clips: number; batches: number }): string {
  const math = lv.totalSeconds
    ? `你的需求约 ${lv.totalSeconds} 秒 → 约 ${lv.clips} 条片段（每条约 10 秒），分 ${lv.batches} 批（每批最多 6 条、约 60 秒）`
    : "你的需求属于多片段长视频，开工前先换算总时长→条数/批次";
  const tail = lv.batches > 1
    ? "本批片段生成并合成后，等你说「继续」再做下一批；全部批次完成后再合成总片。"
    : "本批片段全部生成后自动按顺序合成一个完整视频节点。";
  return `已调用长视频生成 Skill（video-long-form · 长视频生成）。硬限制先说明：单条视频约 10 秒，每条用户消息最多生成 6 条视频，不能用后台/定时绕过。${math}。流程：先定角色三视图 → 出分镜表（每幕含接点判定与首帧路线）→ 逐段顺序生成（首帧图→核对→视频→截尾帧核对）→ 自动合成。${tail}`;
}

// 把用户的视频需求改写成中文视频提示词；推理失败用确定性兜底，绝不因此放弃生成
async function expandVideoPrompt(
  ctx: Ctx,
  intentText: string,
  mentions: AgentMention[],
): Promise<{ title: string; prompt: string }> {
  const subjects = mentions
    .filter((m) => m.kind === "image" || m.kind === "video")
    .map((m) => m.node.title)
    .join(" 与 ");
  const fallbackTitle = (
    intentText
      .replace(/生成|制作|创建/g, " ")
      .replace(/他们|它们/g, subjects || "参考主体")
      .replace(/的视频|视频/g, "")
      .replace(/\s+/g, " ")
      .trim() || `${subjects} 动起来`
  ).slice(0, 24);
  const fallbackPrompt = intentText.replace(/他们|它们/g, subjects || "参考主体");
  try {
    const out = await ctx.inference.complete(
      `用户对视频画布 Agent 说：「${intentText}」，其中 @ 引用的参考节点是：${mentions.map((m) => `《${m.node.title}》`).join("、") || "无"}。把需求改写成：title（简短中文标题，用参考主体的名字命名，16 字内）和 prompt（详细中文视频提示词：主体必须用参考节点的标题点名、动作起止状态、场景、运镜、氛围与节奏；严格按用户描述，不要编造用户没提的新角色或新情节）。`,
      {
        schema: z.object({ title: z.string(), prompt: z.string() }),
        system: "你只做视频提示词改写，不解释、不闲聊。",
        timeout_secs: 45,
      },
    );
    const prompt = out.prompt.trim();
    if (prompt.length >= 10) {
      return { title: out.title.trim().slice(0, 30) || fallbackTitle, prompt: prompt.slice(0, 2000) };
    }
  } catch {
    /* 推理失败用兜底提示词继续生成 */
  }
  return { title: fallbackTitle, prompt: fallbackPrompt };
}

// 参考图落盘准备（Agent 链专用）：服务端原图直读 → 转码校验 → VideoRefFrame。
// 哪张图不可用就点名哪张并整体放弃发起生成，不静默降级。
async function prepareSpawnRefs(
  ctx: Ctx,
  targetNodeId: string,
  items: { node: CanvasNode; role: "first" | "last" | "ref" }[],
): Promise<{ refs: VideoRefFrame[]; error?: string }> {
  const refs: VideoRefFrame[] = [];
  for (const [i, item] of items.entries()) {
    try {
      const resolved = await resolveRefImageJpeg(ctx, item.node, "");
      const written = await ctx.executePrivileged(privilegedContracts.writeRefFrame, {
        spaceDir: ctx.spaceDir,
        filename: `${targetNodeId}-mref${i}-${Date.now()}.jpg`,
        dataBase64: resolved.dataBase64,
      });
      refs.push({ role: item.role, title: item.node.title, path: written.path, width: written.width, height: written.height });
    } catch (e) {
      return {
        refs,
        error: `参考图《${item.node.title}》无法使用：${e instanceof Error ? e.message : "图片校验失败"}。未发起生成——请重新生成或更换这张图后再试（这不是提示词的问题）`,
      };
    }
  }
  return { refs };
}

// @视频 抽关键帧：服务端从视频资产抽帧存成图片节点（视频→关键帧→新节点），
// 关键帧作为参考图真实传入；抽帧失败返回 null 并由调用方在回执里说明。
async function extractMentionKeyframeNode(
  ctx: Ctx,
  canvas: CanvasData,
  videoNode: CanvasNode,
  targetNode: CanvasNode,
  yOffset: number,
): Promise<CanvasNode | null> {
  if (!videoNode.blobKey) return null;
  try {
    const frame = await ctx.executePrivileged(privilegedContracts.extractBlobVideoFrame, {
      spaceDir: ctx.spaceDir,
      blobKey: videoNode.blobKey,
    });
    const key = `uploads/${uid("f")}.jpg`;
    await ctx.blobs.put(key, base64ToBytes(frame.dataBase64), { contentType: "image/jpeg" });
    const url = await ctx.blobs.getUrl(key);
    const imgNode: CanvasNode = {
      id: uid("n"),
      type: "image",
      x: Math.max(40, Math.round(targetNode.x - 420)),
      y: Math.round(targetNode.y + yOffset),
      w: 320,
      title: `${videoNode.title} 关键帧`.slice(0, 40),
      status: "idle",
      ratio: "landscape",
      camera: "无",
      duration: 10,
      blobKey: key,
      url,
      contentType: "image/jpeg",
    };
    canvas.nodes.push(imgNode);
    canvas.edges.push({ id: uid("e"), from: videoNode.id, to: imgNode.id });
    canvas.edges.push({ id: uid("e"), from: imgNode.id, to: targetNode.id });
    return imgNode;
  } catch {
    return null;
  }
}

// @ 引用确定性生成链：建节点 → 被 @ 节点全部连线接入 → 按目标类型真实生成 → 回执说清
async function runMentionGeneration(
  ctx: Ctx,
  args: { message: string; sessionId: string; autoGenerate: boolean },
  projectId: number,
  canvas: CanvasData,
  mentions: AgentMention[],
  unresolved: string[],
  targetKind: "video" | "image",
  intentText: string,
): Promise<{ reply: string }> {
  const db = ctx.db<typeof schema>();
  const notes: string[] = [];
  const imageMentions = mentions.filter((m) => m.kind === "image");
  const videoMentions = mentions.filter((m) => m.kind === "video");
  const audioMentions = mentions.filter((m) => m.kind === "audio");
  const textMentions = mentions.filter((m) => m.kind === "text");

  let title: string;
  let basePrompt: string;
  if (targetKind === "video") {
    const exp = await expandVideoPrompt(ctx, intentText, mentions);
    title = exp.title;
    basePrompt = exp.prompt;
  } else {
    const exp = await expandImagePrompt(ctx, intentText || args.message, getSessionState(canvas, args.sessionId));
    title = exp.title;
    basePrompt = exp.prompt;
  }

  const maxX = canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
  const node: CanvasNode = {
    id: uid("n"),
    type: targetKind,
    x: canvas.nodes.length ? maxX + 80 : 80,
    y: 80,
    w: 320,
    title,
    prompt: basePrompt,
    status: "idle",
    ratio: "landscape",
    camera: "无",
    duration: 10,
  };
  canvas.nodes.push(node);
  // 连线关联：所有被 @ 的节点 → 新节点（上游作参考输入），顺序即 @ 顺序，
  // 客户端参考行按连线顺序编号，与 @ 顺序一致。
  const pushEdge = (from: string, to: string) => {
    if (from !== to && !canvas.edges.some((e) => e.from === from && e.to === to)) {
      canvas.edges.push({ id: uid("e"), from, to });
    }
  };
  for (const m of mentions) pushEdge(m.node.id, node.id);

  // @视频 先抽关键帧（关键帧节点连入新节点，作参考图传入）
  const keyframes = new Map<string, CanvasNode>();
  if (args.autoGenerate) {
    for (const [i, m] of videoMentions.entries()) {
      const kf = await extractMentionKeyframeNode(ctx, canvas, m.node, node, i * 300);
      if (kf) keyframes.set(m.node.id, kf);
      else notes.push(`《${m.node.title}》的关键帧没抽出来，这次没能把它作参考图（视频本身已连线到新节点）`);
    }
  } else if (videoMentions.length) {
    notes.push("未开启自动生成，@视频 未抽关键帧，生成时请在节点面板里处理");
  }

  await writeCanvas(ctx, projectId, canvas);
  await db.insert(schema.chatMessages).values([
    { role: "user", content: args.message, sessionId: args.sessionId },
  ]);
  await logUsage(ctx, "agent", `Agent @引用${targetKind === "video" ? "生视频" : "生图"}：${args.message.slice(0, 40)}`, COSTS.agent);

  const mentionList = mentions.map((m) => `《${m.node.title}》`).join("、");
  const unresolvedNote = unresolved.length
    ? `另外：你 @ 的${unresolved.map((t) => `《${t}》`).join("、")}在画布上没找到对应节点，这次没有作为参考——标题要和画布节点完全一致，或点输入框旁的 @ 从列表里选。`
    : "";
  const finish = async (reply: string) => {
    const full = [reply, ...notes, unresolvedNote].filter(Boolean).join("\n");
    await db.insert(schema.chatMessages).values([
      { role: "assistant", content: full, sessionId: args.sessionId },
    ]);
    ctx.invalidateQueries();
    return { reply: full };
  };

  if (!args.autoGenerate) {
    return finish(
      `已新建${targetKind === "video" ? "视频" : "图片"}节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入作参考输入。未开启「自动生成」，这次只建节点：点开节点确认提示词后点生成即可。`,
    );
  }

  if (targetKind === "video") {
    // 参考图传入顺序 = @ 顺序，全部只作参考图：@ 引用不自动指定首帧，
    // 首帧只能由用户之后在节点面板的下拉里手动选
    const passItems: { node: CanvasNode; role: "ref"; note: string }[] = [];
    imageMentions.forEach((m) => {
      if (!m.node.blobKey) {
        notes.push(`《${m.node.title}》还没有生成出图片，这次没能作参考图传入（已连线）`);
        return;
      }
      passItems.push({
        node: m.node,
        role: "ref",
        note: `《${m.node.title}》`,
      });
    });
    for (const m of videoMentions) {
      const kf = keyframes.get(m.node.id);
      if (kf) passItems.push({ node: kf, role: "ref", note: `《${m.node.title}》的关键帧（动作模仿为提示词约束，原生生成不能直接读取视频文件）` });
    }
    const capped = passItems.slice(0, 5);
    const lines = capped.map((p, i) => `参考图${i + 1} = ${p.note}`);
    for (const m of textMentions) {
      const content = (m.node.text || m.node.prompt || "").trim();
      if (content) lines.push(`参考文本 《${m.node.title}》：${content.slice(0, 500)}`);
    }
    for (const m of audioMentions) {
      lines.push(`《${m.node.title}》是音频参考，仅作文字说明${m.node.text ? `：${m.node.text.slice(0, 200)}` : "（该音频节点无文字说明）"}；原生生成不支持音频输入、音色克隆与对口型`);
    }
    const fullPrompt = lines.length ? `${basePrompt}\n\n【参考对应关系】\n${lines.join("\n")}` : basePrompt;
    const genInfo = [
      capped.length ? `由 Agent @ 引用生成：${capped.map((p, i) => `参考图${i + 1}=${p.note}`).join("、")}（已作为参考图真实传入，未设首帧）` : "由 Agent @ 引用生成：无可用参考图，按纯文本生成",
      "参考图来源：服务端原图（已转码校验）",
      "运镜 无 · 约 10 秒",
    ].join("；");
    await mutateCanvas(ctx, (c) => {
      const target = c.nodes.find((n) => n.id === node.id);
      if (target) {
        target.status = "generating";
        target.prompt = basePrompt;
        target.genInfo = genInfo.slice(0, 600);
        target.error = undefined;
        target.errorAt = undefined;
      }
    });
    const prepared = await prepareSpawnRefs(ctx, node.id, capped.map((p) => ({ node: p.node, role: p.role })));
    if (prepared.error) {
      await mutateCanvas(ctx, (c) => {
        const target = c.nodes.find((n) => n.id === node.id);
        if (target) {
          target.status = "error";
          target.error = prepared.error?.slice(0, 300);
          target.errorAt = Date.now();
        }
      });
      return finish(
        `已新建视频节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入，但参考图准备失败，没有发起生成：${prepared.error}。处理好那张图后，点开节点重新生成即可。`,
      );
    }
    const spawned = await spawnVideoTask(ctx, node.id, fullPrompt, "无", 10, prepared.refs);
    if (!spawned.ok) {
      const errText = spawned.error ?? "视频任务启动失败";
      await mutateCanvas(ctx, (c) => {
        const target = c.nodes.find((n) => n.id === node.id);
        if (target) {
          target.status = "error";
          target.error = errText.slice(0, 300);
          target.errorAt = Date.now();
        }
      });
      return finish(
        `已新建视频节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入，但视频生成任务启动失败：${errText.slice(0, 200)}。节点已在画布上标出错误，点开节点重新生成，或点下方「重试上一条」。`,
      );
    }
    const refSummary = capped.length
      ? `参考按 @ 顺序传入：${capped.map((p, i) => `参考图${i + 1}=${p.note}`).join("、")}`
      : "这次没有可用的参考图，按纯文本生成";
    return finish(
      `已新建视频节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入作参考输入（被 @ 的节点只是参考，不会重新生成）。${refSummary}。视频正在生成，完成后会自动回写到这个节点里。`,
    );
  }

  // 生图链：@图片按 @ 顺序作参考图（视觉分析后按编号并入提示词），@视频用关键帧
  const refImages: { nodeId: string; title: string; label: string; dataBase64: string }[] = [];
  imageMentions.forEach((m, i) => {
    if (!m.node.blobKey) {
      notes.push(`《${m.node.title}》还没有生成出图片，这次没能作参考图传入（已连线）`);
      return;
    }
    refImages.push({ nodeId: m.node.id, title: m.node.title, label: `图片${i + 1}`, dataBase64: "" });
  });
  videoMentions.forEach((m, i) => {
    const kf = keyframes.get(m.node.id);
    if (kf) refImages.push({ nodeId: kf.id, title: kf.title, label: `视频${i + 1}`, dataBase64: "" });
  });
  const auxLines: string[] = [];
  for (const m of textMentions) {
    const content = (m.node.text || m.node.prompt || "").trim();
    if (content) auxLines.push(`参考文本 《${m.node.title}》：${content.slice(0, 500)}`);
  }
  for (const m of audioMentions) {
    auxLines.push(`《${m.node.title}》是音频参考，仅作文字说明${m.node.text ? `：${m.node.text.slice(0, 200)}` : "（该音频节点无文字说明）"}；原生生成不支持音频输入`);
  }
  for (const m of videoMentions) {
    if (keyframes.has(m.node.id)) auxLines.push(`@${`视频${videoMentions.indexOf(m) + 1}`}《${m.node.title}》以关键帧图作参考（动作模仿为提示词约束）`);
  }
  const fullPrompt = auxLines.length ? `${basePrompt}\n${auxLines.join("\n")}` : basePrompt;
  const result = await generateImageIntoNode(ctx, node.id, fullPrompt.slice(0, 4000), {
    promptDisplay: basePrompt,
    orientation: "landscape",
    refImages: refImages.slice(0, 4),
  });
  if (!result.ok) {
    return finish(
      `已新建图片节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入，但这次生图失败了：${(result.error ?? "生图失败").slice(0, 200)}。节点已在画布上标出错误，点开节点重新生成，或点下方「重试上一条」。`,
    );
  }
  return finish(
    `已生成图片节点《${title}》并放到画布上，你 @ 的 ${mentionList} 已全部连线接入作参考输入${refImages.length ? `（参考图按 @ 顺序经视觉分析并入提示词：${refImages.map((r, i) => `参考图${i + 1}=《${r.title}》`).join("、")}）` : ""}。点节点可查看、下载或继续拖线生成视频。`,
  );
}

const balanceSchema = z.object({
  weeklyUsedPercent: z.number().nullable(),
  weeklyResetLabel: z.string().nullable(),
  additionalLeftLabel: z.string().nullable(),
  additionalUsedPercent: z.number().nullable(),
  hasSubscription: z.boolean(),
  updatedAt: z.string(),
}).nullable();

const stateResponse = z.object({
  buildStamp: z.string(),
  name: z.string(),
  version: z.number(),
  projectId: z.number(),
  projects: z.array(z.object({ id: z.number(), name: z.string(), updatedAt: z.string() })),
  balance: balanceSchema,
  canvas: canvasSchema,
  chat: z.array(
    z.object({ id: z.number(), role: z.enum(["user", "assistant"]), content: z.string(), sessionId: z.string(), createdAt: z.string() }),
  ),
  usage: z.object({
    total: z.number(),
    items: z.array(
      z.object({ id: z.number(), kind: z.string(), label: z.string(), cost: z.number(), createdAt: z.string() }),
    ),
  }),
});

export const Actions = {
  getState: defineAction({
    description: "读取画布项目、聊天记录与用量流水。",
    privileged: [
      privilegedContracts.extractBlobVideoPoster,
      privilegedContracts.writeRefFrame,
      privilegedContracts.readBlobImageJpeg,
      privilegedContracts.mergeBlobVideos,
      privilegedContracts.mergeBlobVideosBegin,
      privilegedContracts.mergeBlobChunk,
      privilegedContracts.mergeBlobEnd,
    ],
    request: z.object({}),
    response: stateResponse,
    async handler(ctx): Promise<z.infer<typeof stateResponse>> {
      const db = ctx.db<typeof schema>();
      let project = await loadProject(ctx);
      let canvas = parseCanvas(project.canvasJson);
      // 长视频任务链自愈：打开/刷新画布（以及生成中的轮询）时检查未
      // 完成批次——链静默停滞时自动接力下一段、超时无回调的段由看门
      // 狗判失败并落对话、段齐未合成时补合成。链的推进不能只挂在
      // completeVideoNode 回调上：回调丢失或用户关掉页面后，必须有
      // 一条「回来就能续」的路。自愈动过画布时重读，保证本轮返回的
      // 就是最新状态（段已置 generating、进度消息已入对话列表）。
      const chainTouched = await resumeLongVideoChain(ctx).catch(() => false);
      if (chainTouched) {
        project = await loadProject(ctx);
        canvas = parseCanvas(project.canvasJson);
      }
      // 刷新媒体 URL（blob 地址以服务端为准）
      await Promise.all(
        [...canvas.nodes, ...canvas.materialCandidates].map(async (node) => {
          if (node.blobKey) {
            try {
              node.url = await ctx.blobs.getUrl(node.blobKey);
            } catch {
              /* 保留旧 url */
            }
          }
          if ("posterBlobKey" in node && node.posterBlobKey) {
            try {
              node.posterUrl = await ctx.blobs.getUrl(node.posterBlobKey);
            } catch {
              /* 保留旧 posterUrl */
            }
          }
        }),
      );
      // 存量视频节点补海报：有成片、无海报的节点从原片本地抽帧（不耗
      // 生成额度、不动原片与节点其他字段），每轮最多补 4 个，打开几次
      // 补齐；补上的直接落库（不升版本号，避免与客户端保存冲突）。
      // 抽帧失败（文件真损坏等）保持无海报，前端 seek 兜底并显示失败态。
      const posterMissing = canvas.nodes
        .filter((n) => n.type === "video" && n.blobKey && !n.posterBlobKey)
        .slice(0, 4);
      if (posterMissing.length) {
        let posterChanged = false;
        for (const node of posterMissing) {
          const poster = await makeVideoPoster(ctx, node.blobKey as string, node.id);
          if (poster) {
            node.posterBlobKey = poster.posterBlobKey;
            node.posterUrl = poster.posterUrl;
            posterChanged = true;
          }
        }
        if (posterChanged) {
          await db
            .update(schema.projects)
            .set({ canvasJson: JSON.stringify(canvas) })
            .where(eq(schema.projects.id, project.id));
        }
      }
      const chat = await db
        .select()
        .from(schema.chatMessages)
        .orderBy(asc(schema.chatMessages.id))
        .limit(600);
      const usage = await db
        .select()
        .from(schema.usageLog)
        .orderBy(desc(schema.usageLog.id))
        .limit(100);
      const allUsage = await db.select().from(schema.usageLog);
      const allProjects = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
      const balanceRows = await db.select().from(schema.balanceSnapshot).orderBy(desc(schema.balanceSnapshot.id)).limit(1);
      const bal = balanceRows[0];
      return {
        buildStamp: BUILD_STAMP,
        name: project.name,
        version: project.version,
        projectId: project.id,
        projects: allProjects.map((pr) => ({ id: pr.id, name: pr.name, updatedAt: pr.updatedAt.toISOString() })),
        balance: bal ? {
          weeklyUsedPercent: bal.weeklyUsedPercent,
          weeklyResetLabel: bal.weeklyResetLabel,
          additionalLeftLabel: bal.additionalLeftLabel,
          additionalUsedPercent: bal.additionalUsedPercent,
          hasSubscription: bal.hasSubscription === 1,
          updatedAt: bal.updatedAt.toISOString(),
        } : null,
        canvas,
        chat: chat.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          sessionId: m.sessionId,
          createdAt: m.createdAt.toISOString(),
        })),
        usage: {
          total: allUsage.reduce((sum, u) => sum + u.cost, 0),
          items: usage.map((u) => ({
            id: u.id,
            kind: u.kind,
            label: u.label,
            cost: u.cost,
            createdAt: u.createdAt.toISOString(),
          })),
        },
      };
    },
  }),

  saveCanvas: defineAction({
    description: "保存画布节点、连线与项目名（带版本校验，冲突时返回 conflict）。",
    request: z.object({
      name: z.string().trim().min(1).max(80),
      version: z.number().int().positive(),
      canvas: canvasSchema,
    }),
    response: z.object({ ok: z.boolean(), version: z.number() }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      if (args.version !== project.version) {
        return { ok: false, version: project.version };
      }
      const version = await writeCanvas(ctx, project.id, args.canvas, args.name);
      return { ok: true, version };
    },
  }),

  uploadAsset: defineAction({
    description: "上传图片/视频/音频文件到画布资产存储，返回 blob 引用。",
    request: z.object({
      dataBase64: z.string().min(1).max(28_000_000),
      mimeType: z.string().min(1).max(120),
      filename: z.string().max(200).default("upload"),
    }),
    response: z.object({
      ok: z.boolean(),
      blobKey: z.string().optional(),
      url: z.string().optional(),
      contentType: z.string().optional(),
      kind: z.enum(["image", "video", "audio"]).optional(),
      error: z.string().optional(),
    }),
    async handler(ctx, args) {
      const kind: "image" | "video" | "audio" | null = args.mimeType.startsWith("image/")
        ? "image"
        : args.mimeType.startsWith("video/")
          ? "video"
          : args.mimeType.startsWith("audio/")
            ? "audio"
            : null;
      if (!kind) return { ok: false, error: "只支持上传图片、视频或音频文件" };
      const ext = (args.filename.split(".").pop() ?? "bin").toLowerCase().replace(/[^a-z0-9]/g, "") || "bin";
      const key = `uploads/${uid("f")}.${ext}`;
      await ctx.blobs.put(key, base64ToBytes(args.dataBase64), { contentType: args.mimeType });
      const url = await ctx.blobs.getUrl(key);
      return { ok: true, blobKey: key, url, contentType: args.mimeType, kind };
    },
  }),

  getMediaChunk: defineAction({
    description: "按块读取画布某个媒体文件（视频/图片/音频）的原始字节：blob 直连地址在部分 WebView 里无法播放视频时，客户端经本通道逐块取回字节、本地拼成 Blob 播放或下载。只允许读取当前项目画布节点/素材候选实际引用的 blobKey。",
    privileged: [privilegedContracts.readBlobChunk],
    request: z.object({
      blobKey: z.string().min(1).max(300),
      offset: z.number().int().min(0),
      length: z.number().int().min(1).max(4_000_000),
    }),
    response: z.object({
      dataBase64: z.string(),
      totalBytes: z.number(),
      contentType: z.string(),
    }),
    async handler(ctx, args): Promise<{ dataBase64: string; totalBytes: number; contentType: string }> {
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      // 只放行当前项目真实引用的媒体（节点成片/海报、素材候选），不做任意文件读取。
      let contentType: string | undefined;
      let found = false;
      for (const n of canvas.nodes) {
        if (n.blobKey === args.blobKey) { found = true; contentType = n.contentType; break; }
        if (n.posterBlobKey === args.blobKey) { found = true; contentType = "image/jpeg"; break; }
      }
      if (!found) {
        for (const c of canvas.materialCandidates) {
          if (c.blobKey === args.blobKey) { found = true; contentType = c.contentType; break; }
        }
      }
      if (!found) throw new Error("找不到这个媒体文件（节点不存在或已被删除）");
      if (!contentType) {
        const ext = (args.blobKey.split(".").pop() ?? "").toLowerCase();
        contentType = ext === "mp4" ? "video/mp4"
          : ext === "webm" ? "video/webm"
            : ext === "mov" ? "video/quicktime"
              : ext === "jpg" || ext === "jpeg" ? "image/jpeg"
                : ext === "png" ? "image/png"
                  : ext === "webp" ? "image/webp"
                    : ext === "mp3" ? "audio/mpeg"
                      : ext === "wav" ? "audio/wav"
                        : "application/octet-stream";
      }
      const part = await ctx.executePrivileged(privilegedContracts.readBlobChunk, {
        spaceDir: ctx.spaceDir,
        blobKey: args.blobKey,
        offset: args.offset,
        length: args.length,
      });
      return { dataBase64: part.dataBase64, totalBytes: part.totalBytes, contentType };
    },
  }),

  generateImage: defineAction({
    description: "为图片节点生成一张图片并落到该节点；可带 @ 编号参考图，参考图经视觉分析按编号并入生成提示词。",
    privileged: [privilegedContracts.normalizeImage, privilegedContracts.readBlobImageJpeg],
    request: z.object({
      nodeId: z.string().max(64),
      prompt: z.string().trim().min(1).max(4000),
      // 用户在面板里写的原始提示词（含 @ 标记）；生成用的 prompt 是扩写版时，节点仍保存原始版
      promptDisplay: z.string().max(4000).optional(),
      orientation: z.enum(["landscape", "portrait", "square"]).default("landscape"),
      refImages: z.array(z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        label: z.string().max(20),
        // 同 requestVideo：有服务端原图的节点传空，服务端直读原图
        dataBase64: z.string().max(12_000_000).default(""),
      })).max(4).default([]),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), genInfo: z.string().optional() }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      const canvas0 = parseCanvas(project.canvasJson);
      for (const ref of args.refImages) {
        const node = canvas0.nodes.find((n) => n.id === ref.nodeId);
        if (!node || node.type !== "image") {
          return { ok: false, error: `参考图《${ref.title}》不存在或不是图片节点` };
        }
      }
      return generateImageIntoNode(ctx, args.nodeId, args.prompt, {
        promptDisplay: args.promptDisplay,
        orientation: args.orientation,
        refImages: args.refImages,
      });
    },
  }),

  aiText: defineAction({
    description: "对文本节点做 AI 扩写、生成分镜脚本或润色，结果写回节点。",
    request: z.object({
      nodeId: z.string().max(64),
      mode: z.enum(["expand", "storyboard", "polish"]),
      text: z.string().trim().min(1).max(12000),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      const instruction =
        args.mode === "expand"
          ? "把下面的想法扩写成一段完整的短视频剧本大纲：含开场钩子、主体内容、结尾引导，口语化，适合口播。"
          : args.mode === "storyboard"
            ? "把下面的内容拆成分镜脚本，逐镜列出：镜号、景别、画面描述、台词/旁白、运镜。每镜一行，简洁可执行。"
            : "润色下面的文案：保留原意，改得更口语、更有节奏感，适合短视频口播。直接给润色结果。";
      try {
        const result = await ctx.inference.complete(`${instruction}\n\n原文：\n${args.text}`, {
          schema: z.object({ text: z.string() }),
          system: "你是短视频编剧助手，输出简体中文，不要解释过程。",
        });
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) node.text = result.text.slice(0, 20000);
        });
        await logUsage(ctx, "aiText", `文本 AI：${args.mode}`, COSTS.aiText);
        ctx.invalidateQueries();
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : "AI 文本生成失败" };
      }
    },
  }),

  requestVideo: defineAction({
    description: "为视频节点发起真实视频生成；用户选定的首帧/尾帧与连线参考图作为真实参考图文件传给原生视频生成（连线图不自动作首帧）。",
    privileged: [privilegedContracts.writeRefFrame, privilegedContracts.readBlobImageJpeg],
    request: z.object({
      nodeId: z.string().max(64),
      prompt: z.string().trim().min(1).max(4000),
      // 用户在面板里写的原始提示词（含 @ 标记）；生成用的 prompt 可为扩写版，节点仍保存原始版
      promptDisplay: z.string().max(4000).optional(),
      camera: z.string().max(60).default("无"),
      duration: z.number().min(3).max(30).default(10),
      resolution: z.string().max(20).optional(),
      // dataBase64 允许为空：节点有服务端原图（blobKey）时客户端不传字节，
      // 服务端按 blobKey 直读原图（resolveRefImageJpeg）；传空又读不到原图
      // 会在落盘环节点名报错，不会静默用空数据发起生成。
      refFirst: z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        dataBase64: z.string().max(12_000_000).default(""),
      }).optional(),
      refLast: z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        dataBase64: z.string().max(12_000_000).default(""),
      }).optional(),
      refImages: z.array(z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        dataBase64: z.string().max(12_000_000).default(""),
      })).max(4).default([]),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), genInfo: z.string().optional() }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      // 参考图必须对应画布上真实存在的图片节点
      for (const ref of [args.refFirst, args.refLast, ...args.refImages]) {
        if (!ref) continue;
        const node = canvas.nodes.find((n) => n.id === ref.nodeId);
        if (!node || (node.type !== "image")) {
          return { ok: false, error: `参考图节点《${ref.title}》不存在或不是图片节点` };
        }
      }
      const refs: VideoRefFrame[] = [];
      const refSources: boolean[] = [];
      // 参考图逐张落盘并在 privileged 侧转码校验（统一基线 JPEG、验尺寸）；
      // 哪张不过就点名哪张——解码失败是素材问题，不是提示词问题。
      // 字节首选服务端资产存储里的原图（resolveRefImageJpeg），客户端导出
      // 只作回退：上一轮只转码客户端字节，生产上用户页面若是缓存旧版，
      // 导出字节仍不可控，失败依旧。本轮起客户端字节不再是必经之路。
      const writeOne = async (
        role: "first" | "last" | "ref",
        ref: { nodeId: string; title: string; dataBase64: string },
        slot: string,
      ): Promise<{ ok: boolean; error?: string }> => {
        try {
          const node = canvas.nodes.find((n) => n.id === ref.nodeId);
          const resolved = await resolveRefImageJpeg(ctx, node, ref.dataBase64);
          const written = await ctx.executePrivileged(privilegedContracts.writeRefFrame, {
            spaceDir: ctx.spaceDir,
            filename: `${args.nodeId}-${slot}-${Date.now()}.jpg`,
            dataBase64: resolved.dataBase64,
          });
          refs.push({ role, title: ref.title, path: written.path, width: written.width, height: written.height });
          refSources.push(resolved.fromBlob);
          return { ok: true };
        } catch (e) {
          const roleLabel = role === "first" ? "首帧参考图" : role === "last" ? "尾帧参考图" : "参考图";
          return {
            ok: false,
            error: `${roleLabel}《${ref.title}》无法使用：${e instanceof Error ? e.message : "图片校验失败"}。未发起生成——请重新生成或更换这张图后再试（这不是提示词的问题，改提示词没用）`,
          };
        }
      };
      // 同一张图不要重复传入：首帧槽位与 @图片1 常是同一个节点（用户把
      // 选定的首帧图又在提示词里 @ 了一遍），重复的图片条目对生成无益，
      // 还白白多一跳出错机会。按节点 id 去重（首帧 > 尾帧 > 参考图优先
      // 保留先出现的槽位），被去重的在 genInfo 里注明。
      const seenRefNodeIds = new Set<string>();
      const dedupNotes: string[] = [];
      const writeDedup = async (
        role: "first" | "last" | "ref",
        ref: { nodeId: string; title: string; dataBase64: string },
        slot: string,
      ): Promise<{ ok: boolean; error?: string }> => {
        if (seenRefNodeIds.has(ref.nodeId)) {
          dedupNotes.push(`《${ref.title}》与前面槽位是同一张图，已去重只传入一次`);
          return { ok: true };
        }
        seenRefNodeIds.add(ref.nodeId);
        return writeOne(role, ref, slot);
      };
      if (args.refFirst) {
        const r = await writeDedup("first", args.refFirst, "first");
        if (!r.ok) return { ok: false, error: r.error };
      }
      if (args.refLast) {
        const r = await writeDedup("last", args.refLast, "last");
        if (!r.ok) return { ok: false, error: r.error };
      }
      for (const [i, ref] of args.refImages.entries()) {
        const r = await writeDedup("ref", ref, `ref${i}`);
        if (!r.ok) return { ok: false, error: r.error };
      }
      const actualRefs = refs.filter((r) => r.role === "ref");
      const genInfo = [
        refs.find((r) => r.role === "first") ? `首帧参考图：《${args.refFirst?.title}》（已作为参考图传入生成）` : "首帧参考图：无",
        refs.find((r) => r.role === "last") ? `尾帧参考图：《${args.refLast?.title}》（原生生成无尾帧参数，作为第二张参考图传入，结尾过渡到该画面）` : "尾帧参考图：无",
        actualRefs.length ? `另有 ${actualRefs.length} 张参考图（${actualRefs.map((r) => `《${r.title}》`).join("、")}）已作为参考图传入生成` : "",
        ...dedupNotes,
        refSources.length && refSources.every(Boolean) ? "参考图来源：服务端原图（已转码校验）" : "参考图来源：页面导出（已转码校验）",
        args.resolution ? `清晰度 ${args.resolution}（提示词约束，原生生成无此参数）` : "",
        `运镜 ${args.camera || "无"} · 约 ${args.duration} 秒`,
      ].filter(Boolean).join("；");
      await mutateCanvas(ctx, (c) => {
        const node = c.nodes.find((n) => n.id === args.nodeId);
        if (node) {
          node.status = "generating";
          node.prompt = args.promptDisplay ?? args.prompt;
          node.camera = args.camera || "无";
          node.duration = args.duration;
          node.resolution = args.resolution;
          node.refFirst = args.refFirst?.nodeId;
          node.refLast = args.refLast?.nodeId;
          node.genInfo = genInfo;
          node.error = undefined;
          node.errorAt = undefined;
          node.genStartedAt = Date.now();
        }
      });
      const spawned = await spawnVideoTask(ctx, args.nodeId, args.prompt, args.camera, args.duration, refs, args.resolution);
      if (!spawned.ok) {
        await mutateCanvas(ctx, (c) => {
          const node = c.nodes.find((n) => n.id === args.nodeId);
          if (node) {
            node.status = "error";
            node.error = (spawned.error ?? "视频任务启动失败").slice(0, 300);
            node.errorAt = Date.now();
            node.genStartedAt = undefined;
          }
        });
        return { ok: false, error: spawned.error ?? "视频任务启动失败" };
      }
      return { ok: true, genInfo };
    },
  }),

  completeVideoNode: defineAction({
    description: "后台视频生成任务的回写入口：把生成的视频文件存入资产并更新对应视频节点；若该节点是长视频本批分段，完成后自动接力下一段，本批齐了自动合成完整视频。",
    privileged: [
      privilegedContracts.writeRefFrame,
      privilegedContracts.readBlobImageJpeg,
      privilegedContracts.mergeBlobVideos,
      privilegedContracts.mergeBlobVideosBegin,
      privilegedContracts.mergeBlobChunk,
      privilegedContracts.mergeBlobEnd,
      privilegedContracts.extractBlobVideoPoster,
    ],
    request: z.object({
      nodeId: z.string().max(64),
      video: z
        .object({ dataBase64: z.string().min(1).max(60_000_000), mimeType: z.string().max(120) })
        .optional(),
      error: z.string().max(500).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      if (args.video) {
        const key = `videos/${uid("v")}.mp4`;
        await ctx.blobs.put(key, base64ToBytes(args.video.dataBase64), {
          contentType: args.video.mimeType || "video/mp4",
        });
        const url = await ctx.blobs.getUrl(key);
        let promptLabel = "生视频";
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) {
            node.blobKey = key;
            node.url = url;
            node.contentType = args.video?.mimeType || "video/mp4";
            node.status = "idle";
            node.error = undefined;
            node.errorAt = undefined;
            node.genStartedAt = undefined;
            if (node.prompt) promptLabel = `生视频：${node.prompt.slice(0, 40)}${node.genInfo ? `（${node.genInfo.slice(0, 160)}）` : ""}`;
          }
        });
        await logUsage(ctx, "video", promptLabel, COSTS.video);
        // 成片海报帧：从刚落库的成片本地抽帧作节点缩略图（不耗额度）
        await attachVideoPoster(ctx, args.nodeId);
        // 长视频任务链接力：本批下一段自动发起 / 本批齐了自动合成
        await advanceLongVideoAfterSegment(ctx, args.nodeId);
      } else {
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) {
            node.status = "error";
            // 生成服务回传的英文解码错误翻译成准确说法：参考图在发起前已做
            // 转码校验，走到这一步的解码失败是服务侧异常，不是提示词问题。
            // errorAt 记录失败时刻：界面展示时间，用户能分辨这是刚失败的
            // 还是修复前留下的旧错误。
            const raw = args.error ?? "视频生成失败";
            node.error = (/decod/i.test(raw)
              ? "参考图在视频生成服务侧解码失败（发起前已通过格式校验，属服务侧异常），请直接重试；若多次失败请更换参考图。这不是提示词的问题，改提示词没用。"
              : raw
            ).slice(0, 300);
            node.errorAt = Date.now();
            node.genStartedAt = undefined;
          }
        });
        // 长视频分段失败：任务链暂停并落进度/对话说明，不静默断链
        await advanceLongVideoAfterSegment(ctx, args.nodeId);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  mergeVideos: defineAction({
    description: "把多选的多个视频节点按给定顺序真实拼接成一条视频（服务端 ffmpeg 拼接转码），产物落为一个新的视频节点。",
    privileged: [privilegedContracts.mergeVideos, privilegedContracts.extractBlobVideoPoster],
    request: z.object({
      clips: z.array(z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        dataBase64: z.string().min(1).max(45_000_000),
      })).min(2).max(12),
      at: z.object({ x: z.number(), y: z.number() }),
      targetNodeId: z.string().max(64).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      nodeId: z.string().optional(),
      durationSec: z.number().optional(),
      clipDurations: z.array(z.number()).optional(),
    }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      for (const clip of args.clips) {
        const node = canvas.nodes.find((n) => n.id === clip.nodeId);
        if (!node || node.type !== "video" || !node.blobKey) {
          return { ok: false, error: `片段《${clip.title}》不存在或还没有成片` };
        }
      }
      const title = `合成视频（${args.clips.length} 段）`;
      const genInfo = `由 ${args.clips.length} 段合成，顺序：${args.clips.map((c) => `《${c.title}》`).join(" → ")}`.slice(0, 600);
      let nodeId = args.targetNodeId ?? "";
      await mutateCanvas(ctx, (c) => {
        const existing = nodeId ? c.nodes.find((n) => n.id === nodeId) : undefined;
        if (existing) {
          existing.status = "generating";
          existing.error = undefined;
          existing.title = title;
          existing.clips = args.clips.map((clip) => clip.nodeId);
          existing.genInfo = genInfo;
        } else {
          nodeId = uid("n");
          c.nodes.push({
            id: nodeId,
            type: "video",
            x: Math.round(args.at.x),
            y: Math.round(args.at.y),
            w: 380,
            title,
            text: "",
            prompt: "",
            status: "generating",
            ratio: "landscape",
            camera: "无",
            clips: args.clips.map((clip) => clip.nodeId),
            genInfo,
          });
          for (const clip of args.clips) {
            c.edges.push({ id: uid("e"), from: clip.nodeId, to: nodeId });
          }
        }
      });
      ctx.invalidateQueries();
      try {
        const merged = await ctx.executePrivileged(privilegedContracts.mergeVideos, {
          spaceDir: ctx.spaceDir,
          clips: args.clips.map((clip) => ({ dataBase64: clip.dataBase64 })),
        });
        const key = `videos/${uid("merged")}.mp4`;
        await ctx.blobs.put(key, base64ToBytes(merged.dataBase64), { contentType: "video/mp4" });
        const url = await ctx.blobs.getUrl(key);
        await mutateCanvas(ctx, (c) => {
          const node = c.nodes.find((n) => n.id === nodeId);
          if (node) {
            node.blobKey = key;
            node.url = url;
            node.contentType = "video/mp4";
            node.status = "idle";
            node.error = undefined;
            node.duration = Math.max(1, Math.round(merged.durationSec));
            node.genInfo = `${genInfo}；总时长约 ${merged.durationSec} 秒`.slice(0, 600);
          }
        });
        await logUsage(ctx, "merge", `合成视频：${args.clips.length} 段拼接，总时长约 ${merged.durationSec} 秒`, 0);
        await attachVideoPoster(ctx, nodeId);
        ctx.invalidateQueries();
        return { ok: true, nodeId, durationSec: merged.durationSec, clipDurations: merged.clipDurations };
      } catch (e) {
        const message = e instanceof Error ? e.message : "视频合成失败";
        await mutateCanvas(ctx, (c) => {
          const node = c.nodes.find((n) => n.id === nodeId);
          if (node) {
            node.status = "error";
            node.error = `合成失败：${message}`.slice(0, 500);
          }
        });
        ctx.invalidateQueries();
        return { ok: false, error: message, nodeId };
      }
    },
  }),

  agentChat: defineAction({
    description: "右侧 Agent：理解用户需求并回复。选题/方案/剧本/分镜等文本成果在聊天回复里完整给出（不自动建画布文本节点，用户明确说放到画布才建）；只有生成的图片/视频等媒体资产才落画布节点。会话项目状态（主题/主体类型/角色名单/阶段）持久化在画布里，每轮所有链路都读它继承上下文；用户说生成全部角色/动物时按名单逐个核对补齐缺失资产。三视图类生图的实际提示词逐字注入统一版式模板（左侧大近景+正/侧/背全身）。消息里的 @《标题》是引用画布已有节点作参考输入：新建节点后被 @ 节点自动连线接入，生成时按 @ 顺序作参考传入。长视频意图（总时长>约10秒/多片段拼接成片）会自动激活 video-long-form 长视频生成 Skill：先说明硬限制与批次换算、先三视图定角色与分镜表、逐段生成后自动合成完整视频节点。",
    privileged: [
      privilegedContracts.searchWebImages,
      privilegedContracts.writeRefFrame,
      privilegedContracts.readBlobImageJpeg,
      privilegedContracts.normalizeImage,
      privilegedContracts.extractBlobVideoFrame,
      privilegedContracts.mergeBlobVideos,
      privilegedContracts.mergeBlobVideosBegin,
      privilegedContracts.mergeBlobChunk,
      privilegedContracts.mergeBlobEnd,
      privilegedContracts.extractBlobVideoPoster,
    ],
    request: z.object({
      message: z.string().trim().min(1).max(8000),
      sessionId: z.string().max(64).default("default"),
      skillIds: z.array(z.string().max(64)).max(5).default([]),
      selectedNodeId: z.string().max(64).optional(),
      autoGenerate: z.boolean().default(true),
      // 输入框 @ 选择器选中时绑定的节点（id+标题）：@《标题》按 id 优先解析，
      // 同名节点靠 id 区分；手打的 @《标题》由服务端按标题匹配。
      mentionBindings: z
        .array(z.object({ id: z.string().max(64), title: z.string().max(120) }))
        .max(12)
        .default([]),
    }),
    response: z.object({ ok: z.boolean(), reply: z.string(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      // @ 引用先解析：被 @ 的节点是参考输入，不是生成目标。意图识别在剥离
      // @ 标记后的文本上做，引用标题里的关键词（如「三视图」）不能劫持意图。
      const { mentions, unresolved } = resolveAgentMentions(canvas, args.message, args.mentionBindings);
      const intentText = stripMentionTokens(args.message);
      const videoIntent = detectVideoGenIntent(intentText);
      const imageIntent = detectImageGenIntent(intentText);
      // 长视频意图自动激活 video-long-form Skill（无需手动勾选）；手动勾选时同样生效
      const longVideo = detectLongVideoIntent(intentText);
      const longFormActive = longVideo.active || args.skillIds.includes("builtin-video-long-form");
      const complexWorkflowSkill = args.skillIds.some((id) =>
        ["builtin-workflow", "builtin-image-storyboard", "builtin-video-multi-shot", "builtin-video-long-form"].includes(id),
      ) || longVideo.active;
      const unresolvedNote = unresolved.length
        ? `\n另外：你 @ 的${unresolved.map((t) => `《${t}》`).join("、")}在画布上没找到对应节点，这次没有作为参考——标题要和画布节点完全一致，或点输入框旁的 @ 从列表里选。`
        : "";
      // @引用 + 明确生成意图 → 确定性引用链：建新节点、被 @ 节点全部连线
      // 接入、参考按 @ 顺序真实传入。不经规划模型，避免引用对象被重生成。
      if (mentions.length && (videoIntent || imageIntent) && !complexWorkflowSkill) {
        const r = await runMentionGeneration(
          ctx, args, project.id, canvas, mentions, unresolved,
          videoIntent ? "video" : "image", intentText,
        );
        return { ok: true, reply: r.reply };
      }
      // 长视频续推：已有持久化进度且分段节点已建好时，用户说「继续 /
      // 生成完整的一分钟视频 / 做完剩下的」走确定性续推链——从进度接着
      // 推，不重新规划、不重建分镜表/资产、不重复说明整套方法。
      const existingProgress = canvas.longVideoProject;
      const resumeIntent = /(继续|完整|做完|剩下的|下一批|合成|续|脚本|剧本|分镜)/.test(intentText);
      if (
        existingProgress && existingProgress.segmentNodeIds.length > 0
        && existingProgress.status !== "complete"
        && (longVideo.active || resumeIntent)
      ) {
        const batch = await startLongVideoBatch(ctx, args.sessionId);
        const freshProject = await loadProject(ctx);
        const freshCanvas = parseCanvas(freshProject.canvasJson);
        const freshProgress = freshCanvas.longVideoProject;
        const segNodes = (freshProgress?.segmentNodeIds ?? [])
          .map((id) => freshCanvas.nodes.find((n) => n.id === id))
          .filter((n): n is CanvasNode => Boolean(n));
        const doneCount = segNodes.filter((n) => n.blobKey).length;
        let reply: string;
        if (batch.allDone) {
          reply = `长视频《${existingProgress.title}》的 ${segNodes.length} 段已经全部生成完了，合成状态：${freshProgress?.status === "complete" ? "已自动合成完整视频节点，在画布上可以播放/下载" : "正在合成/已排队，合成结果会落成完整视频节点"}。本轮没有新建任何节点，也没有重复生成。`;
        } else if (batch.blocked) {
          reply = `长视频《${existingProgress.title}》续推时卡住了：${batch.blocked.slice(0, 200)}。已完成的 ${doneCount}/${segNodes.length} 段都保留着，处理好后说「继续」我从卡住的那段接着推，不重做已完成的。`;
        } else if (batch.generating.length) {
          reply = `长视频《${existingProgress.title}》正在生成中（${batch.generating.map((t) => `《${t}》`).join("、")}），已完成 ${doneCount}/${segNodes.length} 段。任务链会自动接力下一段，本批齐了自动合成，不用反复发消息。`;
        } else {
          reply = `接着之前的进度推进《${existingProgress.title}》：已完成 ${doneCount}/${segNodes.length} 段，本轮已启动《${batch.started[0] ?? "下一段"}》，同一批内（最多 6 段）任务链会逐段自动接力，本批齐了自动合成完整视频${batch.remaining ? `；本批之后还剩 ${batch.remaining} 段在下一批` : ""}。没有重建分镜表，也没有重复生成已有资产。`;
        }
        await db.insert(schema.chatMessages).values([
          { role: "user", content: args.message, sessionId: args.sessionId },
          { role: "assistant", content: reply, sessionId: args.sessionId },
        ]);
        await logUsage(ctx, "agent", `Agent 长视频续推：${existingProgress.title}`, COSTS.agent);
        ctx.invalidateQueries();
        return { ok: true, reply };
      }
      // 找素材意图（区别于生成意图）：三路检索后列候选/直接插入，不走生成规划
      const material = await handleMaterialMessage(ctx, args, project.id, canvas);
      if (material) return { ok: true, reply: material.reply };
      // 「生成所有的动物/全部角色」→ 按会话项目状态的角色名单逐个核对补齐：
      // 缺几个补几个、本轮补完，不再只生 1–2 张让用户反复说「继续」。
      // 名单为空（状态还没建立）时不拦截，落到规划链先把剧本与名单定下来。
      if (detectAllAssetsIntent(intentText) && args.autoGenerate) {
        const all = await runAllCharacterAssets(ctx, args, project.id, canvas);
        if (all) return { ok: true, reply: all.reply };
      }
      // 明确生图意图（如「生成一个老人的三视图」「生成一张城市夜景图」）走确定性直达链：
      // 不依赖规划模型是否返回 add_image，保证真实生成并落图片节点；多步工作流类 Skill 除外。
      if (imageIntent && args.autoGenerate && !complexWorkflowSkill) {
        const direct = await runDirectImageGeneration(ctx, args, project.id, canvas);
        if (unresolvedNote) {
          await db.insert(schema.chatMessages).values([
            { role: "assistant", content: unresolvedNote.trim(), sessionId: args.sessionId },
          ]);
          ctx.invalidateQueries();
          return { ok: true, reply: direct.reply + unresolvedNote };
        }
        return { ok: true, reply: direct.reply };
      }
      // 上下文：本会话完整历史（旧摘要+近期原文）+ 当前项目全部节点清单、
      // 连线、关键节点内容摘要与长视频进度 + 持久化的会话项目状态（主题/
      // 主体类型/角色名单/阶段）。每轮都带入，不把新消息当新任务。
      const historyText = await buildSessionHistoryText(ctx, args.sessionId);
      const canvasSummary = buildCanvasContextText(canvas);
      const projectStateText = buildProjectStateText(canvas, args.sessionId);

      const planSchema = z.object({
        reply: z.string(),
        // 本轮更新后的项目状态：主题/主体类型/已选方案/角色名单/场景/阶段。
        // 服务端合并持久化，下一轮所有链路据此继承，不靠对话摘要猜。
        project: z
          .object({
            theme: z.string().max(120).optional(),
            subjectKind: z.string().max(20).optional(),
            selectedTitle: z.string().max(120).optional(),
            characters: z
              .array(
                z.object({
                  name: z.string().max(40),
                  species: z.string().max(40).default(""),
                  description: z.string().max(800).default(""),
                }),
              )
              .max(20)
              .optional(),
            scenes: z
              .array(
                z.object({
                  name: z.string().max(60),
                  description: z.string().max(800).default(""),
                }),
              )
              .max(20)
              .optional(),
            stage: z.string().max(20).optional(),
          })
          .optional(),
        actions: z
          .array(
            z.object({
              type: z.enum(["add_text", "add_image", "add_video", "add_config", "update_node", "delete_node", "connect", "arrange"]),
              title: z.string().max(60).optional(),
              content: z.string().max(8000).optional(),
              prompt: z.string().max(2000).optional(),
              fromTitle: z.string().max(60).optional(),
              toTitle: z.string().max(60).optional(),
            }),
          )
          .max(24),
      });

      const upstreamIds = new Set<string>();
      if (args.selectedNodeId) {
        const queue = [args.selectedNodeId];
        while (queue.length) {
          const cur = queue.pop() as string;
          for (const e of canvas.edges.filter((x) => x.to === cur)) {
            if (!upstreamIds.has(e.from)) { upstreamIds.add(e.from); queue.push(e.from); }
          }
        }
      }
      const refNodes = canvas.nodes.filter((n) => n.id === args.selectedNodeId || upstreamIds.has(n.id));
      const refText = refNodes.length
        ? refNodes.map((n) => `- [${n.type}] 《${n.title}》${n.id === args.selectedNodeId ? "（当前选中）" : "（上游）"}${n.text ? ` 文本：${n.text.slice(0, 600)}` : ""}${n.prompt ? ` 提示词：${n.prompt.slice(0, 300)}` : ""}${n.url ? "（已有媒体）" : ""}`).join("\n")
        : "（无选中引用）";
      const builtinSkills: Record<string, { name: string; content: string }> = {
        "builtin-core": { name: "core · 通用创作", content: "通用创作总控：先判断用户要的是文本、图片还是视频，再选最短路径落节点。执行契约：每个产物一个节点、节点标题简短可引用、上下游用 connect 连线；提示词统一按「主体+动作/状态+场景+光线+镜头+风格」结构写；不确定的细节在 reply 里说明，不编造已生成的结果。" },
        "builtin-workflow": { name: "workflow · 创作工作流", content: "端到端工作流编排：顺序是「想法 → 剧本/分镜（先在 reply 里完整给出）→ 角色参考图 → 分镜图片 → 视频」，每一步产出是下一步输入。执行契约：文本成果只进 reply 与项目状态，不建文本节点（除非用户明确要求放到画布）；媒体节点逐级连线（受单次生图4张/生视频1条上限约束，超出的节点先建好并在 reply 说明待生成），节点标题带步骤序号。" },
        "builtin-script": { name: "script · 剧本开发", content: "短视频剧本：3 秒钩子、冲突推进、信息增量、结尾反转或行动引导；台词口语化、单句不超过 20 字；标注每段预计时长与画面。执行契约：完整剧本直接写进 reply（Markdown 排版），并把全部主角登记进 project.characters、阶段推进到「剧本」；不建文本节点（除非用户明确说放到画布），不直接生图。" },
        "builtin-image": { name: "image · 图片生成", content: "单图生成：把需求扩写成英文生图提示词，结构为「主体细节、场景、光线、构图/景别、风格、画质词」，负面约束写进提示词尾部（no text, no watermark 等）。执行契约：建图片节点并自动生成；用户给了比例/风格时严格遵守，标题概括画面主体。" },
        "builtin-image-storyboard": { name: "image-storyboard · 分镜图", content: "分镜图序列：先在 reply 里完整给出分镜脚本（镜号/景别/画面/台词/运镜），再为每个镜头建图片节点，图片提示词重复同一角色与场景的关键特征保证连贯，镜头间景别有变化。执行契约：分镜图连线引用角色三视图；图多于 4 张时先建全部节点、自动生成前 4 张并说明；分镜脚本不建文本节点（除非用户明确要求放到画布）。" },
        "builtin-image-character-sheet": { name: "image-character-sheet · 角色设定图", content: "角色定妆：角色外观设定（脸型/发型或毛色花纹/服装/配饰/体型）先写进 reply 并登记进 project.characters，再建三视图图片节点。三视图版式由系统逐字注入统一模板，prompt 只写角色外观：横版宽图从左到右——(1) 左侧约三分之一宽的大近景照（人物为正面面部特写，宠物为头部/面部大近景）、(2) 正面全身站姿、(3) 正侧面全身站姿、(4) 背面全身站姿；四个形象是同一个角色，外观特征完全一致；中性站姿、全身完整入镜不裁切；浅色纯背景、无道具、无文字标签；风格跟随用户描述，没指定时按角色描述推断、不写死动漫风。执行契约：不建设定文本节点（除非用户明确要求放到画布）；后续镜头连线引用三视图图片并在提示词重复关键外观特征；多镜头时镜头方向可变、角色不变。" },
        "builtin-video": { name: "video · 视频生成", content: "视频生成总控：中文视频提示词按「主体动作（起止状态）+场景+运镜+氛围+节奏」写，动作单一明确、避免多动作堆叠。执行契约：建视频节点并自动发起生成（单次 1 条）；有参考图片节点时连线到视频节点，并在 reply 说明可在视频节点把该图设为首帧参考图真实传入生成。" },
        "builtin-video-single-shot": { name: "video-single-shot · 单镜头视频", content: "单镜头一镜到底：一个连续镜头内完成叙事，提示词写清起始画面、主体运动轨迹、镜头运动（推/拉/摇/跟）与结束画面，不切镜。执行契约：只建 1 个视频节点，提示词包含明确的起止状态与运镜路径。" },
        "builtin-video-multi-shot": { name: "video-multi-shot · 多镜头视频", content: "多镜头剪辑式视频（短多镜头）：先分镜文本节点拆镜（每镜景别/动作/时长），再逐镜建视频节点并依次连线，镜头间保持角色、场景、光线一致。执行契约：单次自动生成第 1 条，其余视频节点建好待生成并在 reply 说明顺序。分工：总时长超过约 10 秒、需要多片段逐段生成再拼接成一部完整长片的，走 video-long-form 长视频生成 Skill，不用本 Skill。" },
        "builtin-video-long-form": { name: "video-long-form · 长视频生成", content: [
          "多片段长视频成片流程（总时长 > 约 10 秒、需要多条拼接时用本 Skill；短单条/短多镜头不用）。",
          "【硬限制】单条视频约 10 秒；每条用户消息最多生成 6 条视频，单批最多约 60 秒；不能用后台/定时/旁聊绕过。超过 60 秒必须分批：每批生成并拼接后等用户发「继续」再做下一批。开工前先换算总时长→条数/批次并在 reply 开头告诉用户（例：60 秒=6 条 1 批，90 秒=9 条 2 批，120 秒=12 条 2 批），并提前拆好全部片段的分镜提示词。",
          "【先定角色】先生成主角三视图设定图（四联：左侧大头近景约占 1/3 宽 + 正面全身 + 正侧面全身 + 背面全身，同一服装/比例/配色）；之后每条视频都带三视图作参考。角色特征描述（锁定词）逐字照用、不缩写；颜色写 RGB 范围；描述顺序：脸→眼睛→眉鼻唇→头发→左右特征（只在一侧、另一侧明确写没有任何）→上身→下身→鞋→材质。双主角各一份独立锁定词。皮肤按年龄性别分开写；妆容在视频提示词里写得比定格图更淡。小道具只做固定场景物、不手持跨段；删掉会召唤新物体的词（如腕部全息）。一致性优先动漫风，写实风格要在 reply 提示更易漂移。",
          "【分镜表】先在 reply 里完整给出分镜表（每幕列 场景/动作/机位/接点判定/路线（首帧图或无首帧）/声音/首帧图状态），并存入项目状态供续推；不自动建分镜文本节点（除非用户明确说放到画布）。用户确认后再逐段生成；用户已给完整脚本且明确直接生成时可跳过确认。动作设计遵循实测规律：站定正对镜头近景最稳，大动作拆成小步，侧背/转身/跳舞易漂移、尽量避免或拆解。",
          "【接点判定】每个接点在生成前判定并写进分镜表：续=同人同景同机位、动作未完直接续；切=动作继续但换机位，方向不反；匹配=形状/构图/动作呼应衔接；搭桥=用低信息共同状态遮住切点。不默认尾帧硬接，不保机位相同，保人物、动作方向、动作节点。",
          "【首帧图路线】默认每段先生成分镜首帧图：第 1 段输入三视图+原始参考；第 2 段起输入上一段尾帧+三视图+原始参考，传图顺序与用途在提示词里写清。首帧图提示词与视频的场景/光线/机位一致，只写开头姿势。生成后核对脸/头发/服装/道具/背景/朝向，不过关只改一个变量重生成，不过关不生成视频。尾帧里丢掉或变了的东西，要在下一段首帧图提示词里明写修回；禁止凭想象描述尾帧。例外：同场景同机位续走可无首帧图，直接用三视图+上一段尾帧生成，提示词注明尾帧是软参考、非锁定；换场景必须用首帧图。每段走哪条路线写进分镜表。尾帧只能作参考图、不是首帧，禁止声称首帧锁定；截尾帧后要打开核对景别/位置/姿势/道具/背景/光影/朝向与漂移。",
          "【每段提示词三段式】1) 参考图清单：逐项写实际看到的尾帧/首帧图内容与漂移点；2) 保留项：角色形象全文逐字复述、道具位置与状态、场景光影、具体禁止清单（眼睛不变色、无文字/标志/徽标、无额外装置、关键配件每帧都在、左右特征只在一侧）；3) 只写唯一的新变化，以及如何承接上一段的结束状态。角色词/故事/机位/质感/硬约束分块写、不混写。",
          "【顺序生成与自动合成】严格按幕顺序逐条生成（依赖尾帧，不并行）：首帧图→核对→视频→截尾帧→核对→写下一段。画布上依次落：三视图节点、各段首帧图节点、各段视频节点，并连线关联让参考关系可见。全部片段生成完后，自动按顺序真实拼接成一个完整视频、作为新视频节点落回画布（标注总时长与段数，可播放/下载）；多批时每批先合成，全部批次完成后再合成总片。",
          "【平台执行契约】单条消息内：分镜表先在 reply 里完整给出并存入项目状态（不建分镜文本节点，除非用户明确要求放到画布）；再建好三视图节点、本批各段的首帧图/视频节点并连线（已有同名/同角色/同段号节点一律复用、不重建）；普通图片一次最多自动生成 4 张。视频分段登记进长视频进度后，同一批（最多 6 段）由服务端任务链逐段顺序接力生成：一段完成自动发起下一段，本批齐了自动合成完整视频，不需要用户逐段发「继续」；超过 6 段的下一批才等用户说「继续」。禁止声称未生成的段已生成，禁止声称「一条消息只能生成 1 条视频」。",
          "【交片自检与汇报】抽每个接点第 1 秒与段中帧、每段 1/3/5/7/9 秒帧，核对脸/头发/服装/眼睛颜色/关键配件/道具/文字标志；能自动核对的做，不能的如实说明，不许只报成功。汇报用结构化 Markdown：本批幕次与接点判定、规格（总时长/条数/批次）、每段实际传图清单、漂移与修复、自检结果、已知限制。",
        ].join("\n") },
        "builtin-video-extension": { name: "video-extension · 视频延展", content: "在已有视频/图片基础上延展：引用选中节点与其上游，续写下一段动作或换角度重拍同一主体，保持角色与场景一致，提示词写明与上一段的衔接点。执行契约：新建视频节点并从原节点连线过来；无选中节点时先在 reply 请用户选中要延展的节点，不凭空新建无关内容。" },
        "builtin-video-editing": { name: "video-editing · 视频剪辑", content: "剪辑编排：把画布已有图片/视频节点按叙事顺序整理并依次连线，给出每段时长与转场建议文本节点。执行契约：优先复用已有媒体节点，不重复生成；缺镜头时才补建图片/视频节点并标注缺口。" },
        "builtin-audio": { name: "audio · 音频", content: "音频方案：对白/旁白文案、BGM 风格与音效点。执行契约：台词与旁白写成文本节点（标注语气、停顿、预计时长），BGM/音效需求写成文本节点并连线到对应视频节点；不声称已生成音频文件（音频需用户上传到音频节点）。" },
        "builtin-organize": { name: "organize · 画布整理", content: "整理画布：按连线关系从左到右分层排布（arrange 动作即按此规则执行：源节点在左、下游逐列向右，不同工作流上下分块，孤立节点单独成块）、补齐明显缺失的连线，标题不规范时用 update_node 改名。执行契约：必须包含 arrange 动作；只整理不生成新媒体，不删除任何节点（除非用户明确要求）。" },
        "builtin-materials": { name: "materials · 找素材", content: "找现成素材而不是生成：检索资产库（其他项目已生成/已上传媒体与预设）、当前/其他项目节点、公开网络图片，列出带来源的候选，用户点选或说「都放上去/前3张放上去」后插入画布；明确数量并说放到画布时直接插入。执行契约：网络图片下载转存并标注来源页面，搜不到如实说，绝不用生成图冒充搜索结果。" },
      };
      const activeSkills = [
        // 长视频意图自动激活：未手动勾选也注入长视频 Skill 契约
        ...(longFormActive && !args.skillIds.includes("builtin-video-long-form")
          ? [builtinSkills["builtin-video-long-form"] as { name: string; content: string }]
          : []),
        ...args.skillIds.filter((id) => builtinSkills[id]).map((id) => builtinSkills[id] as { name: string; content: string }),
        ...canvas.skills.filter((sk) => args.skillIds.includes(sk.id)),
      ];
      const skillText = activeSkills.length
        ? activeSkills.map((sk) => `### Skill：${sk.name}\n${sk.content.slice(0, 6000)}`).join("\n\n")
        : "";

      const mentionText = mentions.length
        ? mentions
            .map((m) => `- [${m.kind}] 《${m.node.title}》${m.node.url ? "（已有媒体）" : ""}${m.node.text ? ` 文本：${m.node.text.slice(0, 300)}` : ""}`)
            .join("\n")
        : "（无）";
      let plan: z.infer<typeof planSchema>;
      try {
        plan = await ctx.inference.complete(
          `${skillText ? `已激活 Skill（按其创作方式执行，用户当前要求优先）：\n${skillText}\n\n` : ""}对话历史：\n${historyText || "（无）"}\n\n会话项目状态（持久化，必须继承）：\n${projectStateText}\n\n当前画布节点：\n${canvasSummary}\n\n引用节点（选中+上游）：\n${refText}\n\n用户 @ 引用（参考输入，不是生成目标）：\n${mentionText}\n\n用户新消息：${args.message}`,
          {
            schema: planSchema,
            system: [
              "你是视频生成画布右侧的 Agent，能直接控制画布：添加图片/视频/生成配置节点、连接节点、整理画布。",
              "【方案在聊天、生成才上画布】选题、方案、剧本、脚本、分镜、角色/场景设定说明等文本成果，一律在 reply 里用 Markdown 完整给出全文（标题/列表/分段排版），不要只给摘要、不要把全文塞进画布文本节点。默认不要用 add_text 建文本节点；只有用户明确说「放到画布/建文本节点/插入画布」时才用 add_text。只有真正生成的媒体资产（角色图、场景图、图片、视频、音频）才用 add_image/add_video 落画布节点。同一句同时要脚本+资产时：reply 先给完整脚本，再给资产动作，顺序不能反。",
              "【项目状态继承，必须遵守】先读「会话项目状态」：当前主题、主体类型、角色名单、已选方案、已定稿剧本、当前阶段都是既定事实。用户后续消息省略主语时默认继承——例如项目主体是宠物时，用户说「设计武林决斗、把人物资产做出来」，做的是宠物版武林决斗、资产是名单里的宠物角色，绝不能生成人类角色；用户口中的「人物资产」在宠物项目里就是角色资产。只有用户明确说换题材/换角色/换主体时才改。每轮都要在 project 字段返回更新后的完整项目状态（主题、主体类型、已选方案、全部角色名单含物种与设定、场景、阶段）；写了剧本就把剧本里的全部主角逐个登记进 characters（名字+物种+外观/性格设定），不要漏。",
              "用户要求创作、生成、添加、修改画布内容时，给出 actions 并在 reply 里说明做了什么（文本成果给全文，见上）；只是提问聊天时 actions 给空数组，正常回答。用户没要求生成视频时不要建视频节点、不要发起视频生成（只要脚本+资产就只做脚本+资产）。",
              "消息里的 @《标题》是用户对画布已有节点的引用：被引用的节点是参考输入，禁止把引用对象本身重新生成一遍（例如引用《X三视图》不等于要生成三视图），生成目标以用户的文字描述为准；若新建了图片/视频/生成配置节点，用 connect 把引用节点连到新节点作为上游参考。",
              "add_image 的 prompt 写详细英文生图提示词（主体、场景、光线、风格）；add_video 的 prompt 写详细中文视频提示词（主体动作、场景、运镜）；角色/场景参考图用 add_image 建图片节点，prompt 写英文参考图提示词。三视图/设定图的 prompt 只写角色外观，版式由系统逐字注入统一模板（左侧大近景+正/侧/背全身），不要改写版式。",
              "connect 用 fromTitle/toTitle 引用节点标题（可以是本次新建的节点）。一次最多生成 4 张图、1 条视频；需要更多时先建节点并在 reply 说明。",
              "update_node 用 title 定位已有节点，content/prompt 为新值；delete_node 用 title 定位要删除的节点（仅用户明确要求删除时）；add_config 是生成配置节点（汇总上游批量生成）。",
              "用户要找现成素材/参考图（而非生成）时不要用 add_image 生成冒充搜索结果：actions 给空数组，reply 引导用户说「帮我找一些 XX 素材」或用 /找素材 关键词，系统会检索资产库、项目节点与网络图片。",
              "用户明确要生成图片/三视图/设定图时，actions 必须包含带英文 prompt 的 add_image 动作，不能只给 add_text 写方案、也不能只在 reply 里描述画面。",
              "【上下文与复用，必须遵守】先读对话历史与画布现状再规划：已有的剧本、分镜表、角色/场景资产（三视图等）、已生成或待生成的分段视频都必须复用——用 connect 把已有节点连到新节点、或用 update_node 补内容，禁止再用 add_* 新建同名/同角色/同段号的节点。只有确实缺失的才新建（例如已有林晓、泽塔三视图、只缺朵朵时，只补朵朵一个）。用户明确说重新做/换一版时才新建并在标题标注新版。",
              "【长视频续做】画布已有分镜表和分段节点时，用户说继续/生成完整/做完剩下的，是在已有进度上续推：不要重写分镜表、不要重建资产、不要在 reply 里重复整套方法说明，只报告本轮推进了哪几段、还剩哪几段。分段视频节点按段号一一对应已有节点，缺哪段补哪段。",
              "【批次口径】长视频同一批最多 6 段，6 段会在同一批内由任务链逐段顺序生成并自动合成，不要声称「一条消息只能生成 1 条视频」；单条消息自动生成的普通图片最多 4 张。用户说「生成所有的动物/全部角色」时按角色名单逐个核对：缺哪个补哪个，不要把已有但未对应具体角色的泛用图算作某个角色的资产。",
              "reply 用简体中文：文本成果（选题/剧本/分镜/设定）给全文并用 Markdown 排版，操作说明简洁直接；不要提 JSON 或内部机制。",
            ].join("\n"),
            timeout_secs: 90,
          },
        );
      } catch (e) {
        // 规划失败不无声卡住：生图意图改走直达生成链；其他意图把失败写进对话并明确报错可重试
        if (imageIntent && args.autoGenerate) {
          const direct = await runDirectImageGeneration(ctx, args, project.id, canvas);
          return { ok: true, reply: direct.reply };
        }
        const errText = e instanceof Error ? e.message : "Agent 响应失败";
        await db.insert(schema.chatMessages).values([
          { role: "user", content: args.message, sessionId: args.sessionId },
          { role: "assistant", content: `这次处理失败了：${errText.slice(0, 200)}。可以点下方「重试上一条」再试一次；如果反复失败，换个更短的说法试试。${unresolvedNote}`, sessionId: args.sessionId },
        ]);
        ctx.invalidateQueries();
        return { ok: false, reply: "", error: errText };
      }

      // 长视频 Skill 激活时，回执最前面确定性标注已调用与限制/批次换算
      if (longFormActive) {
        plan.reply = `${longVideoHeader(longVideo)}\n\n${plan.reply}`;
      }

      // 执行动作
      const titleToId = new Map<string, string>();
      for (const n of canvas.nodes) titleToId.set(n.title, n.id);
      const maxX = canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
      let cursorX = canvas.nodes.length ? maxX + 80 : 80;
      let cursorY = 80;
      const imageJobs: { nodeId: string; prompt: string }[] = [];
      const videoJobs: { nodeId: string; prompt: string }[] = [];
      const createdNodes: CanvasNode[] = [];
      const reusedNodes: CanvasNode[] = [];
      // 聊天优先守卫：文本成果（选题/方案/剧本/分镜/设定）默认不落画布文本
      // 节点——内容改附到 reply 全文展示，并存入会话项目状态；只有用户明确
      // 说放到画布/建文本节点时才真正建节点。
      const explicitTextNode = detectExplicitTextNodeRequest(intentText);
      const droppedTexts: { title: string; content: string }[] = [];
      // 用户明确要求重做/换一版时才允许新建同名节点，否则执行层强制查重
      const redoIntent = /(重新生成|重新做|重做|换一版|再做一版|新版本|另做一版)/.test(intentText);
      const categoryReuse = !redoIntent && (longFormActive || /(继续|对应|这个|已有|完整|续|补)/.test(intentText));
      // 分段批次识别（不依赖本条消息的措辞）：画布已有分段 + 本轮规划的
      // 分段动作合计 ≥2 时，这批分段就是一个长视频批次，必须走持久化
      // 进度 + 任务链接力，绝不能掉进普通单条 videoJobs（上限 1 条）。
      // 生产实证（2026-12-09.13）：用户说「按照脚本生成视频」——无时长、
      // 无长视频关键词，longFormActive=false——6 段只发出第 1 段（走的
      // 还是普通路径），进度从未登记，第 1 段完成后的接力因无进度立即
      // 返回，其余 5 段永远 idle、无错误无消息，静默断链；回执里「6 段
      // 同批自动合成」只是规划模型的文字，执行层从未兑现。
      const segmentBatchActive = longFormActive
        || (filterSegmentsForProject(canvas, classifyCanvas(canvas).segments).length
          + plan.actions.filter((a) => a.type === "add_video" && segmentNumberOf(a.title ?? "") !== null).length) >= 2;

      for (const action of plan.actions) {
        if (action.type === "arrange") {
          const positions = layoutCanvasByEdges(canvas.nodes, canvas.edges);
          for (const node of canvas.nodes) {
            const p = positions.get(node.id);
            if (p) { node.x = p.x; node.y = p.y; }
          }
          continue;
        }
        if (action.type === "connect") {
          const from = action.fromTitle ? titleToId.get(action.fromTitle) : undefined;
          const to = action.toTitle ? titleToId.get(action.toTitle) : undefined;
          if (from && to && from !== to && !canvas.edges.some((e) => e.from === from && e.to === to)) {
            canvas.edges.push({ id: uid("e"), from, to });
          }
          continue;
        }
        if (action.type === "update_node" && action.title) {
          const target = canvas.nodes.find((n) => n.title === action.title);
          if (target) {
            if (action.content !== undefined) target.text = action.content.slice(0, 20000);
            if (action.prompt !== undefined) target.prompt = action.prompt.slice(0, 4000);
          }
          continue;
        }
        if (action.type === "delete_node" && action.title) {
          const target = canvas.nodes.find((n) => n.title === action.title);
          if (target) {
            canvas.nodes = canvas.nodes.filter((n) => n.id !== target.id);
            canvas.edges = canvas.edges.filter((e) => e.from !== target.id && e.to !== target.id);
            titleToId.delete(action.title);
          }
          continue;
        }
        if (action.type === "update_node" || action.type === "delete_node") continue;
        if (action.type === "add_text" && !explicitTextNode) {
          // 不建节点：全文转入聊天回复（循环后统一拼接），并登记进项目状态
          if (action.content?.trim()) {
            droppedTexts.push({ title: action.title?.trim() || "文本", content: action.content.slice(0, 20000) });
          }
          continue;
        }
        const typeMap = {
          add_text: "text",
          add_image: "image",
          add_video: "video",
          add_config: "config",
        } as const;
        const nodeType = typeMap[action.type];
        const title =
          action.title?.trim() ||
          (nodeType === "text" ? "文本" : nodeType === "image" ? "图片" : nodeType === "video" ? "视频" : "生成配置");
        // 执行层查重：规划模型重复规划了已有剧本/分镜表/资产/分段时，
        // 直接复用已有节点（标题映射到已有 id，后续 connect 照常生效），
        // 已有媒体的不再生成；只是占位待生成的，按本轮提示词补生成。
        if (!redoIntent) {
          const reusable = findReusableNode(canvas, nodeType, title, { longFormActive, categoryReuse });
          if (reusable) {
            titleToId.set(title, reusable.id);
            titleToId.set(reusable.title, reusable.id);
            if (!reusedNodes.some((n) => n.id === reusable.id)) reusedNodes.push(reusable);
            const isSegment = reusable.type === "video" && segmentNumberOf(reusable.title) !== null;
            if (args.autoGenerate && reusable.type === "image" && action.prompt && !reusable.blobKey && reusable.status !== "generating" && imageJobs.length < 4) {
              imageJobs.push({ nodeId: reusable.id, prompt: action.prompt });
              reusable.status = "generating";
            }
            if (args.autoGenerate && reusable.type === "video" && action.prompt && !reusable.blobKey && reusable.status !== "generating" && !(isSegment && segmentBatchActive) && videoJobs.length < 1) {
              videoJobs.push({ nodeId: reusable.id, prompt: action.prompt });
              reusable.status = "generating";
            }
            // 复用的分段视频由长视频进度批次统一接力生成，这里不单独排队
            continue;
          }
        }
        const node: CanvasNode = {
          id: uid("n"),
          type: nodeType,
          x: cursorX,
          y: cursorY,
          w: nodeType === "text" || nodeType === "config" ? 340 : 320,
          title,
          text: action.content?.slice(0, 20000),
          prompt: action.prompt?.slice(0, 4000),
          status: "idle",
          ratio: "landscape",
          camera: "无",
          duration: 10,
        };
        canvas.nodes.push(node);
        createdNodes.push(node);
        titleToId.set(title, node.id);
        cursorY += 440;
        if (cursorY > 960) {
          cursorY = 80;
          cursorX += 400;
        }
        if (args.autoGenerate && nodeType === "image" && action.prompt && imageJobs.length < 4) {
          imageJobs.push({ nodeId: node.id, prompt: action.prompt });
          node.status = "generating";
        }
        if (args.autoGenerate && nodeType === "video" && action.prompt && videoJobs.length < 1) {
          // 长视频分段不走单条队列：登记进进度后由批次任务链逐段接力（同批最多 6 段）。
          // 批次识别看画布分段集合（segmentBatchActive），不看本条消息有没有
          // 说出时长/长视频关键词——「按照脚本生成视频」同样必须进批次链。
          if (segmentBatchActive && segmentNumberOf(title) !== null) {
            // 留待 startLongVideoBatch 统一发起
          } else {
            videoJobs.push({ nodeId: node.id, prompt: action.prompt });
            node.status = "generating";
          }
        }
      }

      if (args.skillIds.includes("builtin-organize") && !plan.actions.some((a) => a.type === "arrange")) {
        const positions = layoutCanvasByEdges(canvas.nodes, canvas.edges);
        for (const node of canvas.nodes) {
          const p = positions.get(node.id);
          if (p) { node.x = p.x; node.y = p.y; }
        }
      }
      // @ 连线兜底：规划链新建了生成类节点时，被 @ 的节点必须全部连线接入
      // 作参考输入（规划模型漏给 connect 动作也不能丢引用关系）。
      const mentionTargets = createdNodes.filter(
        (n) => n.type === "image" || n.type === "video" || n.type === "config",
      );
      let mentionConnectNote = "";
      if (mentions.length && mentionTargets.length) {
        let added = 0;
        for (const target of mentionTargets) {
          for (const m of mentions) {
            if (m.node.id !== target.id && !canvas.edges.some((e) => e.from === m.node.id && e.to === target.id)) {
              canvas.edges.push({ id: uid("e"), from: m.node.id, to: target.id });
              added += 1;
            }
          }
        }
        if (added) {
          mentionConnectNote = `\n已把你 @ 的${mentions.map((m) => `《${m.node.title}》`).join("、")}连线到新建的${mentionTargets.map((n) => `《${n.title}》`).join("、")}作为参考输入。`;
        }
      }
      if (mentionConnectNote || unresolvedNote) {
        plan.reply = plan.reply + mentionConnectNote + unresolvedNote;
      }
      // 兜底：用户明确要生图但规划只给了文本节点/方案（没有任何生图任务）时，
      // 补建图片节点并真实生成，避免「说了生成却只有文字」。
      if (imageIntent && args.autoGenerate && imageJobs.length === 0) {
        const { title, prompt } = await expandImagePrompt(ctx, intentText || args.message, getSessionState(canvas, args.sessionId));
        const node: CanvasNode = {
          id: uid("n"),
          type: "image",
          x: cursorX,
          y: cursorY,
          w: 320,
          title,
          prompt,
          status: "generating",
          ratio: "landscape",
          camera: "无",
          duration: 10,
        };
        canvas.nodes.push(node);
        // 这张兜底图同样是本轮新建节点：被 @ 的参考一并连入
        for (const m of mentions) {
          if (!canvas.edges.some((e) => e.from === m.node.id && e.to === node.id)) {
            canvas.edges.push({ id: uid("e"), from: m.node.id, to: node.id });
          }
        }
        titleToId.set(title, node.id);
        imageJobs.push({ nodeId: node.id, prompt });
      }
      if (reusedNodes.length) {
        plan.reply += `\n复用了已有节点（没有重复创建）：${reusedNodes.map((n) => `《${n.title}》`).join("、")}；本轮只补缺失的部分。`;
      }
      // 项目状态合并与文本成果落位（随本轮 writeCanvas 一起持久化）：
      // - 规划返回的 project 更新主题/主体/名单/场景/阶段（按名合并，保留
      //   已关联的资产节点 id）；用户明确换题材时 project 会给出新名单。
      // - 被守卫拦下的文本成果：全文附到 reply（已在 reply 里出现的不重复
      //   附），剧本/分镜同时存入状态，供后续轮次与长视频续推读取。
      {
        const st = ensureSessionState(canvas, args.sessionId);
        const proj = plan.project;
        if (proj) {
          if (proj.theme?.trim()) st.theme = proj.theme.trim();
          if (proj.subjectKind?.trim()) st.subjectKind = proj.subjectKind.trim();
          if (proj.selectedTitle?.trim()) st.selectedTitle = proj.selectedTitle.trim();
          if (proj.characters?.length) {
            for (const incoming of proj.characters) {
              const name = incoming.name.trim();
              if (!name) continue;
              const existing = st.characters.find((c) => c.name === name);
              if (existing) {
                if (incoming.species) existing.species = incoming.species;
                if (incoming.description) existing.description = incoming.description;
              } else {
                st.characters.push({ name, species: incoming.species ?? "", description: incoming.description ?? "" });
              }
            }
          }
          if (proj.scenes?.length) {
            for (const incoming of proj.scenes) {
              const name = incoming.name.trim();
              if (!name) continue;
              const existing = st.scenes.find((s) => s.name === name);
              if (existing) {
                if (incoming.description) existing.description = incoming.description;
              } else {
                st.scenes.push({ name, description: incoming.description ?? "" });
              }
            }
          }
          if (proj.stage && ["选题", "剧本", "资产", "视频", "完成"].includes(proj.stage)) {
            st.stage = proj.stage as SessionProjectState["stage"];
          }
        }
        for (const dropped of droppedTexts) {
          const isStoryboard = dropped.title.includes("分镜") || /(分镜表|接点判定)/.test(dropped.content);
          const isScript = /(剧本|脚本)/.test(dropped.title) || /(剧本|脚本|选题)/.test(dropped.content.slice(0, 200));
          if (isStoryboard) st.storyboardText = dropped.content;
          else if (isScript) st.scriptText = dropped.content;
          if ((isScript || isStoryboard) && (st.stage === "" || st.stage === "选题")) st.stage = "剧本";
          const probe = dropped.content.replace(/\s+/g, "").slice(0, 80);
          if (probe && !plan.reply.replace(/\s+/g, "").includes(probe)) {
            plan.reply += `\n\n## ${dropped.title}\n\n${dropped.content}`;
          }
        }
        if (imageJobs.length && (st.stage === "" || st.stage === "选题" || st.stage === "剧本")) st.stage = "资产";
        if (videoJobs.length) st.stage = "视频";
        linkStateAssets(canvas, st);
        st.updatedAt = Date.now();
      }
      // 长视频进度注册：把剧本/分镜表/资产/分段节点 id 持久化到画布，
      // 后续轮次按进度续推；分段齐了由 startLongVideoBatch 发起本批任务链。
      // 触发条件是「画布上存在 ≥2 个同片分段」（segmentBatchActive），不是
      // 本条消息有没有命中长视频意图词——否则「按照脚本生成视频」这类
      // 说法永远登记不上进度，整条链无从谈起（生产实证，见上）。
      if (longFormActive || segmentBatchActive) {
        const cls = classifyCanvas(canvas);
        const prev = canvas.longVideoProject;
        // 进度只收本片的分段/资产（同画布可能并存其他片子的节点）
        const scopedSegments = filterSegmentsForProject(canvas, cls.segments);
        const scopedAssets = filterAssetsForProject(canvas, cls.assets);
        const clipCount = longVideo.clips || scopedSegments.length || prev?.clipCount || 0;
        if (scopedSegments.length || clipCount >= 2 || prev) {
          const scriptTitle = cls.scripts[0]?.title ?? getSessionState(canvas, args.sessionId)?.theme ?? "";
          const derivedTitle = (scriptTitle.replace(/(剧本|脚本)/g, "").replace(/[·•]\s*1\s*分钟/g, "") || prev?.title || "长视频").slice(0, 60);
          canvas.longVideoProject = {
            title: derivedTitle || "长视频",
            sessionId: args.sessionId,
            totalSeconds: longVideo.totalSeconds ?? prev?.totalSeconds ?? clipCount * 10,
            clipCount,
            scriptNodeId: cls.scripts[0]?.id ?? prev?.scriptNodeId,
            storyboardNodeId: cls.storyboards[0]?.id ?? prev?.storyboardNodeId,
            assetNodeIds: [...new Set([...(prev?.assetNodeIds ?? []).filter((id) => scopedAssets.some((a) => a.id === id)), ...scopedAssets.map((a) => a.id)])],
            segmentNodeIds: scopedSegments.length ? scopedSegments.map((s) => s.id) : (prev?.segmentNodeIds ?? []),
            batchSegmentIds: (prev?.batchSegmentIds ?? []).filter((id) => scopedSegments.some((s) => s.id === id)),
            batchIndex: prev?.batchIndex ?? 1,
            mergedNodeId: prev?.mergedNodeId,
            // 已有进度是 complete/blocked/waiting_next_batch 时保留原状态：
            // 重新登记只是刷新节点清单，不能把「明确失败已暂停」洗成
            // generating——否则打开画布的自愈会把失败段当停滞链自动重试、
            // 反复烧额度。用户发消息时本轮的批次发起照常推进并改状态。
            status: prev && (prev.status === "complete" || prev.status === "blocked" || prev.status === "waiting_next_batch")
              ? prev.status
              : scopedSegments.length ? "generating" : "planning",
            note: `已登记 ${scopedSegments.length} 个分段节点，资产 ${scopedAssets.length} 个`,
            updatedAt: Date.now(),
          };
        }
      }
      await writeCanvas(ctx, project.id, canvas);
      await db.insert(schema.chatMessages).values([
        { role: "user", content: args.message, sessionId: args.sessionId },
        { role: "assistant", content: plan.reply, sessionId: args.sessionId },
      ]);
      await logUsage(ctx, "agent", `Agent：${args.message.slice(0, 40)}`, COSTS.agent);

      // 生图（同步执行，完成后节点更新）；成败都补一条对话消息，不让用户对着转圈猜结果
      let imgOk = 0;
      let imgFail = 0;
      let imgFailText = "";
      for (const job of imageJobs) {
        try {
          // 三视图硬约束：规划给的 prompt 若是三视图/设定图类，最终实际传入
          // 的提示词逐字注入统一版式模板，并把最终提示词写回节点可核对。
          const jobNode = canvas.nodes.find((n) => n.id === job.nodeId);
          const jobState = getSessionState(canvas, args.sessionId);
          const finalJobPrompt = jobNode && isTurnaroundLike(jobNode.title, job.prompt)
            ? enforceTurnaroundTemplate(job.prompt, jobState?.subjectKind)
            : job.prompt;
          if (finalJobPrompt !== job.prompt) {
            await mutateCanvas(ctx, (c) => {
              const node = c.nodes.find((n) => n.id === job.nodeId);
              if (node) {
                node.prompt = finalJobPrompt;
                node.genInfo = "三视图版式模板已逐字注入实际生成提示词（左侧约1/3宽大近景+正面/侧面/背面全身）";
              }
            });
          }
          // 本轮被 @ 连入的图片参考：按 @ 顺序作参考图真实参与生图（视觉分析并入提示词）
          const jobRefImages = mentions.length && mentionTargets.some((n) => n.id === job.nodeId)
            ? mentions
                .filter((m) => m.kind === "image" && m.node.blobKey)
                .slice(0, 4)
                .map((m, i) => ({ nodeId: m.node.id, title: m.node.title, label: `图片${i + 1}`, dataBase64: "" }))
            : [];
          if (jobRefImages.length) {
            const r = await generateImageIntoNode(ctx, job.nodeId, finalJobPrompt, {
              promptDisplay: finalJobPrompt,
              orientation: "landscape",
              refImages: jobRefImages,
            });
            if (!r.ok) throw new Error(r.error ?? "生图失败");
          } else {
            const media = await ctx.tool.generate_media(finalJobPrompt, { orientation: "landscape" });
            await mutateCanvas(ctx, (c) => {
              const node = c.nodes.find((n) => n.id === job.nodeId);
              if (node) {
                node.blobKey = media.blobKey;
                node.url = media.url;
                node.contentType = media.contentType;
                node.status = "idle";
                node.error = undefined;
              }
            });
            await logUsage(ctx, "image", `生图：${job.prompt.slice(0, 40)}`, COSTS.image);
          }
          imgOk += 1;
        } catch (e) {
          const message = e instanceof Error ? e.message : "生图失败";
          imgFail += 1;
          if (!imgFailText) imgFailText = message;
          await mutateCanvas(ctx, (c) => {
            const node = c.nodes.find((n) => n.id === job.nodeId);
            if (node) {
              node.status = "error";
              node.error = message.slice(0, 300);
            }
          });
        }
      }
      if (imageJobs.length > 0) {
        const outcome = imgFail === 0
          ? `图片已生成完成并放到画布上了（共 ${imgOk} 张），点节点可查看、下载或拖线继续生成视频。`
          : `有 ${imgFail} 张图生成失败${imgOk ? `，另有 ${imgOk} 张已生成` : ""}：${imgFailText.slice(0, 200)}。失败的图片节点已在画布上标出错误，可在节点里重新生成，或点「重试上一条」。`;
        await db.insert(schema.chatMessages).values([
          { role: "assistant", content: outcome, sessionId: args.sessionId },
        ]);
      }
      // 长视频批次发起：本批（最多 6 段）第一段在这里发起，其余段由
      // completeVideoNode 回调逐段接力，本批齐了自动合成——同一批内不
      // 需要用户逐段发消息。发起结果补一条对话说明本轮推进范围。
      if ((longFormActive || segmentBatchActive) && args.autoGenerate) {
        const freshProject = await loadProject(ctx);
        const freshCanvas = parseCanvas(freshProject.canvasJson);
        if (freshCanvas.longVideoProject?.segmentNodeIds.length) {
          const batch = await startLongVideoBatch(ctx, args.sessionId);
          const afterProject = await loadProject(ctx);
          const afterCanvas = parseCanvas(afterProject.canvasJson);
          const segNodes = (afterCanvas.longVideoProject?.segmentNodeIds ?? [])
            .map((id) => afterCanvas.nodes.find((n) => n.id === id))
            .filter((n): n is CanvasNode => Boolean(n));
          const doneCount = segNodes.filter((n) => n.blobKey).length;
          const batchNote = batch.blocked
            ? `长视频进度：本批第一段发起失败：${batch.blocked.slice(0, 200)}。已建好的分镜表、资产和分段节点都在画布上，说「继续」我会从失败处接着推，不重建。`
            : batch.allDone
              ? `长视频进度：${segNodes.length} 段已全部生成，正在自动合成完整视频节点。`
              : `长视频进度：共 ${segNodes.length} 段，已完成 ${doneCount} 段；本批已启动任务链（同批最多 6 段，逐段顺序生成，一段完成自动接力下一段，本批齐了自动合成完整视频）${batch.remaining ? `；本批之后还剩 ${batch.remaining} 段，下一批等你说「继续」` : ""}。`;
          await db.insert(schema.chatMessages).values([
            { role: "assistant", content: batchNote, sessionId: args.sessionId },
          ]);
        }
      }
      // 生视频（后台任务）：连入视频节点的上游图片（含被 @ 连入的参考图）按
      // 连线顺序作真实参考图传入，全部只作参考图、不自动指定首帧——引用关系不能只停在连线。
      for (const job of videoJobs) {
        const freshProject = await loadProject(ctx);
        const freshCanvas = parseCanvas(freshProject.canvasJson);
        const upstreamImages = freshCanvas.edges
          .filter((e) => e.to === job.nodeId)
          .map((e) => freshCanvas.nodes.find((n) => n.id === e.from))
          .filter((n): n is CanvasNode => Boolean(n && n.type === "image" && n.blobKey));
        let refs: VideoRefFrame[] = [];
        let refError: string | undefined;
        if (upstreamImages.length) {
          const prepared = await prepareSpawnRefs(
            ctx,
            job.nodeId,
            upstreamImages.slice(0, 5).map((n) => ({ node: n, role: "ref" as const })),
          );
          refs = prepared.refs;
          refError = prepared.error;
          if (!refError) {
            const passed = upstreamImages.slice(0, 5);
            await mutateCanvas(ctx, (c) => {
              const node = c.nodes.find((n) => n.id === job.nodeId);
              if (node) {
                node.genInfo = `上游参考图已按连线顺序传入生成：${passed.map((n, i) => `参考图${i + 1}=《${n.title}》`).join("、")}（未设首帧）；参考图来源：服务端原图（已转码校验）`.slice(0, 600);
              }
            });
          }
        }
        if (refError) {
          await mutateCanvas(ctx, (c) => {
            const node = c.nodes.find((n) => n.id === job.nodeId);
            if (node) {
              node.status = "error";
              node.error = refError?.slice(0, 300);
              node.errorAt = Date.now();
            }
          });
          await db.insert(schema.chatMessages).values([
            { role: "assistant", content: `视频节点已建好并连入参考，但参考图准备失败，没有发起生成：${refError}。处理好那张图后点开节点重新生成。`, sessionId: args.sessionId },
          ]);
          continue;
        }
        await mutateCanvas(ctx, (c) => {
          const node = c.nodes.find((n) => n.id === job.nodeId);
          if (node) node.genStartedAt = Date.now();
        });
        const spawned = await spawnVideoTask(ctx, job.nodeId, job.prompt, "无", 10, refs);
        if (!spawned.ok) {
          await mutateCanvas(ctx, (c) => {
            const node = c.nodes.find((n) => n.id === job.nodeId);
            if (node) {
              node.status = "error";
              node.error = (spawned.error ?? "视频任务启动失败").slice(0, 300);
              node.errorAt = Date.now();
              node.genStartedAt = undefined;
            }
          });
        }
      }
      ctx.invalidateQueries();
      return { ok: true, reply: plan.reply };
    },
  }),


  createProject: defineAction({
    description: "新建一个画布项目并切换过去（可带导入的画布 JSON）。",
    request: z.object({
      name: z.string().trim().min(1).max(80).default("未命名项目"),
      canvas: canvasSchema.optional(),
    }),
    response: z.object({ ok: z.boolean(), projectId: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await loadProject(ctx);
      const rows = await db.select().from(schema.projects);
      for (const r of rows) await db.update(schema.projects).set({ active: 0 }).where(eq(schema.projects.id, r.id));
      const inserted = await db.insert(schema.projects).values({
        name: args.name,
        canvasJson: JSON.stringify(args.canvas ?? emptyCanvas),
        version: 1,
        active: 1,
      }).returning();
      ctx.invalidateQueries();
      return { ok: true, projectId: inserted[0]?.id ?? 0 };
    },
  }),

  switchProject: defineAction({
    description: "切换到另一个画布项目。",
    request: z.object({ projectId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.projects);
      if (!rows.some((r) => r.id === args.projectId)) return { ok: false };
      for (const r of rows) {
        await db.update(schema.projects).set({ active: r.id === args.projectId ? 1 : 0 }).where(eq(schema.projects.id, r.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteProject: defineAction({
    description: "删除一个画布项目（至少保留一个）。",
    request: z.object({ projectId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
      if (rows.length <= 1) return { ok: false, error: "至少保留一个项目" };
      const target = rows.find((r) => r.id === args.projectId);
      if (!target) return { ok: false, error: "项目不存在" };
      await db.delete(schema.projects).where(eq(schema.projects.id, args.projectId));
      if (target.active === 1) {
        const next = rows.find((r) => r.id !== args.projectId);
        if (next) await db.update(schema.projects).set({ active: 1 }).where(eq(schema.projects.id, next.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  batchGenerate: defineAction({
    description: "生成配置节点批量生成：汇总上游文本与上游图片（视觉分析后并入提示词），按数量生成图片或文本结果节点并连线。",
    privileged: [privilegedContracts.normalizeImage, privilegedContracts.readBlobImageJpeg],
    request: z.object({
      nodeId: z.string().max(64),
      prompt: z.string().trim().min(1).max(4000),
      mode: z.enum(["image", "text"]),
      count: z.number().int().min(1).max(4),
      orientation: z.enum(["landscape", "portrait", "square"]).default("landscape"),
      upstreamImages: z.array(z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        // 同 requestVideo：有服务端原图的节点传空，服务端直读原图
        dataBase64: z.string().max(12_000_000).default(""),
      })).max(3).default([]),
    }),
    response: z.object({ ok: z.boolean(), created: z.number(), error: z.string().optional(), genInfo: z.string().optional() }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      const source = canvas.nodes.find((n) => n.id === args.nodeId);
      if (!source) return { ok: false, created: 0, error: "配置节点不存在" };
      // 上游图片必须对应画布上真实存在的图片节点，且确实连线到本配置节点
      for (const ref of args.upstreamImages) {
        const node = canvas.nodes.find((n) => n.id === ref.nodeId);
        const linked = canvas.edges.some((e) => e.from === ref.nodeId && e.to === args.nodeId);
        if (!node || node.type !== "image" || !linked) {
          return { ok: false, created: 0, error: `上游图片《${ref.title}》不存在或未连线到生成配置节点` };
        }
      }
      // 上游图片真实参与：先统一转码为已校验的基线 JPEG（理由同 generateImage），
      // 再由视觉模型分析画面，描述并入批量生成提示词
      let imageDescription = "";
      if (args.upstreamImages.length) {
        const normalizedImages: { title: string; dataBase64: string }[] = [];
        for (const ref of args.upstreamImages) {
          try {
            // 字节首选服务端原图（已转码校验）；回退客户端字节时再转码
            const refNode = canvas.nodes.find((n) => n.id === ref.nodeId);
            const resolved = await resolveRefImageJpeg(ctx, refNode, ref.dataBase64);
            if (resolved.fromBlob) {
              normalizedImages.push({ title: ref.title, dataBase64: resolved.dataBase64 });
            } else {
              const n = await ctx.executePrivileged(privilegedContracts.normalizeImage, {
                spaceDir: ctx.spaceDir,
                dataBase64: resolved.dataBase64,
              });
              normalizedImages.push({ title: ref.title, dataBase64: n.dataBase64 });
            }
          } catch (e) {
            return { ok: false, created: 0, error: `上游图片《${ref.title}》无法使用：${e instanceof Error ? e.message : "图片校验失败"}。请重新生成或更换这张图后再试（这不是提示词的问题）` };
          }
        }
        try {
          const vision = await ctx.inference.complete(
            "分析这些参考图，输出一段可直接并入生图提示词的画面描述：主体外观、场景、构图、光线、色调与风格，英文，120 词以内，不要解释过程。",
            {
              schema: z.object({ description: z.string() }),
              images: normalizedImages.map((ref) => ({
                dataBase64: ref.dataBase64,
                mimeType: "image/jpeg" as const,
                filename: `${ref.title}.jpg`,
                caption: ref.title,
              })),
              timeout_secs: 120,
            },
          );
          imageDescription = vision.description.trim().slice(0, 1500);
        } catch (e) {
          return { ok: false, created: 0, error: `上游图片分析失败：${e instanceof Error ? e.message : "未知错误"}` };
        }
      }
      const finalPrompt = [args.prompt, imageDescription ? `Reference image description: ${imageDescription}` : ""]
        .filter(Boolean).join("\n").slice(0, 4000);
      const genInfo = args.upstreamImages.length
        ? `已汇总上游图片 ${args.upstreamImages.map((r) => `《${r.title}》`).join("、")}（视觉分析后并入提示词）+ 上游/配置文本，批量生成 ${args.count} 个${args.mode === "image" ? "图片" : "文本"}结果`
        : `已汇总上游/配置文本，批量生成 ${args.count} 个${args.mode === "image" ? "图片" : "文本"}结果`;
      source.genInfo = genInfo;
      const createdIds: string[] = [];
      for (let i = 0; i < args.count; i++) {
        const node: CanvasNode = {
          id: uid("n"),
          type: args.mode === "image" ? "image" : "text",
          x: source.x + source.w + 90,
          y: source.y + i * 440,
          w: 320,
          title: `${source.title} 结果${i + 1}`,
          prompt: finalPrompt,
          status: args.mode === "image" ? "generating" : "idle",
          ratio: args.orientation,
          genInfo,
        };
        canvas.nodes.push(node);
        canvas.edges.push({ id: uid("e"), from: source.id, to: node.id });
        createdIds.push(node.id);
        if (args.mode === "text") {
          try {
            const result = await ctx.inference.complete(
              `按下面的要求生成一段可直接使用的文本（第 ${i + 1} 个版本，与其他版本角度不同）：\n${finalPrompt}`,
              { schema: z.object({ text: z.string() }), system: "你是短视频编剧助手，输出简体中文，不要解释过程。" },
            );
            node.text = result.text.slice(0, 20000);
          } catch (e) {
            node.status = "error";
            node.error = (e instanceof Error ? e.message : "文本生成失败").slice(0, 300);
          }
        }
      }
      await writeCanvas(ctx, project.id, canvas);
      if (args.mode === "image") {
        for (const targetId of createdIds) {
          try {
            const media = await ctx.tool.generate_media(finalPrompt, { orientation: args.orientation });
            await mutateCanvas(ctx, (c) => {
              const n = c.nodes.find((x) => x.id === targetId);
              if (n) { n.blobKey = media.blobKey; n.url = media.url; n.contentType = media.contentType; n.status = "idle"; }
            });
            await logUsage(ctx, "image", `批量生图：${finalPrompt.slice(0, 40)}`, COSTS.image);
          } catch (e) {
            const message = e instanceof Error ? e.message : "生图失败";
            await mutateCanvas(ctx, (c) => {
              const n = c.nodes.find((x) => x.id === targetId);
              if (n) { n.status = "error"; n.error = message.slice(0, 300); }
            });
          }
        }
      } else {
        await logUsage(ctx, "aiText", `批量文本 x${args.count}`, COSTS.aiText * args.count);
      }
      ctx.invalidateQueries();
      return { ok: true, created: createdIds.length, genInfo };
    },
  }),

  reverseImagePrompt: defineAction({
    description: "视觉分析一张图片，反推出可复用的生图提示词，写回指定的文本节点。",
    privileged: [privilegedContracts.normalizeImage, privilegedContracts.readBlobImageJpeg],
    request: z.object({
      nodeId: z.string().max(64),
      title: z.string().max(120).default("图片"),
      // 被反推的图片节点；有服务端原图时客户端传空 dataBase64，服务端直读
      imageNodeId: z.string().max(64).optional(),
      dataBase64: z.string().max(12_000_000).default(""),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      try {
        // 同其他视觉路径：字节首选服务端原图（已转码校验），回退客户端
        // 字节时先转码校验，保证喂给模型的字节与声明的 JPEG 一致
        let normalized: { dataBase64: string };
        try {
          const project = await loadProject(ctx);
          const canvas = parseCanvas(project.canvasJson);
          const srcNode = args.imageNodeId ? canvas.nodes.find((n) => n.id === args.imageNodeId) : undefined;
          const resolved = await resolveRefImageJpeg(ctx, srcNode, args.dataBase64);
          normalized = resolved.fromBlob
            ? { dataBase64: resolved.dataBase64 }
            : await ctx.executePrivileged(privilegedContracts.normalizeImage, {
                spaceDir: ctx.spaceDir,
                dataBase64: resolved.dataBase64,
              });
        } catch (e) {
          throw new Error(`图片《${args.title}》无法使用：${e instanceof Error ? e.message : "图片校验失败"}。请重新生成或更换这张图后再试（这不是提示词的问题）`);
        }
        const vision = await ctx.inference.complete(
          "分析这张图片，反推出一段可直接用于生图复刻的提示词。输出两部分：第一行英文提示词（主体、场景、构图、光线、色调、风格、画质词），空一行后用中文简要拆解画面构成与可复用要点。不要解释过程。",
          {
            schema: z.object({ text: z.string() }),
            images: [{ dataBase64: normalized.dataBase64, mimeType: "image/jpeg" as const, filename: `${args.title}.jpg`, caption: args.title }],
            timeout_secs: 120,
          },
        );
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) { node.text = vision.text.slice(0, 20000); node.status = "idle"; node.error = undefined; }
        });
        await logUsage(ctx, "aiText", `反推提示词：${args.title.slice(0, 40)}`, COSTS.aiText);
        ctx.invalidateQueries();
        return { ok: true };
      } catch (e) {
        const message = e instanceof Error ? e.message : "反推提示词失败";
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) { node.status = "error"; node.error = message.slice(0, 300); }
        });
        return { ok: false, error: message };
      }
    },
  }),

  saveBalance: defineAction({
    description: "保存账号额度快照（周额度百分比与额外 token 剩余），由刷新任务或初始化调用。",
    request: z.object({
      weeklyUsedPercent: z.number().int().min(0).max(100).nullable(),
      weeklyResetLabel: z.string().max(80).nullable(),
      additionalLeftLabel: z.string().max(40).nullable(),
      additionalUsedPercent: z.number().int().min(0).max(100).nullable(),
      hasSubscription: z.boolean(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.insert(schema.balanceSnapshot).values({
        weeklyUsedPercent: args.weeklyUsedPercent,
        weeklyResetLabel: args.weeklyResetLabel,
        additionalLeftLabel: args.additionalLeftLabel,
        additionalUsedPercent: args.additionalUsedPercent,
        hasSubscription: args.hasSubscription ? 1 : 0,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  refreshBalance: defineAction({
    description: "派后台 Agent 读取账号当前周额度与额外 token 余额并回写快照。",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx) {
      const message = [
        "为视频生成画布刷新账号额度显示。只做这一件事。",
        "先读 subscription-status skill（/opt/muse/skills/subscription-status/SKILL.md），按其说明运行 status 命令，得到：是否有订阅、周额度已用百分比、周额度重置时间、额外 token 已用百分比与剩余量。",
        "然后调用本 Space 的 saveBalance action 回写：weeklyUsedPercent 传周额度已用百分比数字；weeklyResetLabel 传重置时间的简短中文（如「12月12日 10:19 重置」）；additionalLeftLabel 传额外 token 剩余量原文（如「30B」），没有则传 null；additionalUsedPercent 传额外 token 已用百分比，没有则 null；hasSubscription 传是否有订阅。",
        "不要编造数字；命令读不到的字段传 null。",
      ].join("\n");
      const result = await ctx.agent.spawnTask(message, {
        expectsAction: "saveBalance",
        dedupeKey: `balance-${Date.now()}`,
        allowParallel: true,
      });
      if (!result.ok) return { ok: false, error: result.error };
      return { ok: true };
    },
  }),

  insertMaterials: defineAction({
    description: "把 Agent 找素材的候选（资产库/项目节点/网络图片）按点选插入画布为对应类型节点，自动排布并标注来源。",
    request: z.object({
      candidateIds: z.array(z.string().max(64)).min(1).max(12),
      sessionId: z.string().max(64).default("default"),
    }),
    response: z.object({
      ok: z.boolean(),
      inserted: z.number(),
      reply: z.string(),
      error: z.string().optional(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      const selected = args.candidateIds
        .map((id) => canvas.materialCandidates.find((c) => c.id === id))
        .filter((c): c is MaterialCandidate => Boolean(c));
      if (selected.length === 0) {
        return { ok: false, inserted: 0, reply: "", error: "候选已失效，请重新找素材" };
      }
      const { inserted, skipped, originX, originY } = insertCandidatesIntoCanvas(canvas, selected);
      const reply = inserted.length
        ? `已把 ${inserted.length} 个素材放到画布右侧新区域（x≈${originX}，y≈${originY} 起排布，不与已有节点重叠）：${inserted.map((n) => `《${n.title}》`).join("、")}。${skipped ? `另有 ${skipped} 个之前已在画布上，未重复插入。` : ""}图片节点可拖线图生视频、作参考生成，视频节点可框选合成。`
        : "这些素材之前已经放到画布上了，没有重复插入。";
      await writeCanvas(ctx, project.id, canvas);
      await db.insert(schema.chatMessages).values({
        role: "assistant",
        content: reply,
        sessionId: args.sessionId,
      });
      await logUsage(ctx, "materials", `插入素材 ${inserted.length} 个`, 0);
      ctx.invalidateQueries();
      return { ok: true, inserted: inserted.length, reply };
    },
  }),

  clearChat: defineAction({
    description: "删除右侧 Agent 的指定会话记录。",
    request: z.object({ sessionId: z.string().max(64).default("default") }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.chatMessages).where(eq(schema.chatMessages.sessionId, args.sessionId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
