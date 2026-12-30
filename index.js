// src/index.ts
import { defineTool } from "@deepseek-ai/dsh-tools";

// src/autoresume.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { mkdir as mkdir3, readFile as readFile3, rename as rename3, writeFile as writeFile3 } from "node:fs/promises";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname4, join as join4 } from "node:path";

// src/core.ts
import { randomUUID } from "node:crypto";
import { appendFile, mkdir as mkdir2, rename as rename2, stat as stat2, writeFile as writeFile2 } from "node:fs/promises";

// src/file-cache.ts
import { readFile, stat } from "node:fs/promises";
var FILE_CACHE_MAX_SLOTS = 64;
var slots = new Map;
var counters = new Map;
var totals = { reads: 0, hits: 0, misses: 0, parses: 0 };
function slotKey(slot, path) {
  return `${slot}\x00${path}`;
}
function counterOf(slot) {
  let entry = counters.get(slot);
  if (entry === undefined) {
    entry = { reads: 0, hits: 0, misses: 0, parses: 0 };
    counters.set(slot, entry);
  }
  return entry;
}
function bump(slot, field) {
  counterOf(slot)[field] += 1;
  totals[field] += 1;
}
function keyOf(stats) {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: Number(stats.size),
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs
  };
}
function sameKey(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function put(slot, path, key, value) {
  const physical = slotKey(slot, path);
  slots.delete(physical);
  slots.set(physical, { path, key, value });
  if (slots.size <= FILE_CACHE_MAX_SLOTS)
    return;
  const drop = Math.ceil(FILE_CACHE_MAX_SLOTS / 2);
  let removed = 0;
  for (const oldest of slots.keys()) {
    slots.delete(oldest);
    removed += 1;
    if (removed >= drop)
      break;
  }
}
function peekSlot(slot, path) {
  return slots.get(slotKey(slot, path))?.value;
}
function peekSlotKey(slot, path) {
  return slots.get(slotKey(slot, path))?.key;
}
async function readThrough(slot, path, parse) {
  let stats;
  try {
    stats = await stat(path, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      invalidateSlot(slot, path);
      bump(slot, "misses");
      return;
    }
    throw error;
  }
  const key = keyOf(stats);
  const existing = slots.get(slotKey(slot, path));
  if (existing !== undefined && sameKey(existing.key, key)) {
    bump(slot, "hits");
    return existing.value;
  }
  bump(slot, "misses");
  const text = await readFile(path, "utf8");
  bump(slot, "reads");
  const value = parse(text);
  bump(slot, "parses");
  if (value !== undefined)
    put(slot, path, key, value);
  return value;
}
async function installSlot(slot, path, value, expectedBytes) {
  let stats;
  try {
    stats = await stat(path, { bigint: true });
  } catch {
    invalidateSlot(slot, path);
    return;
  }
  if (Number(stats.size) !== expectedBytes) {
    invalidateSlot(slot, path);
    return;
  }
  put(slot, path, keyOf(stats), value);
}
function invalidateSlot(slot, path) {
  if (path !== undefined) {
    slots.delete(slotKey(slot, path));
    return;
  }
  for (const physical of [...slots.keys()]) {
    if (physical.startsWith(`${slot}\x00`))
      slots.delete(physical);
  }
}

// src/core.ts
import { homedir as homedir2 } from "node:os";
import { dirname as dirname3, join as join3 } from "node:path";

// src/outbox.ts
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
var RECEIPT_OUTBOX_FILE = "receipt-outbox.json";
var RECEIPT_OUTBOX_ENV = "DSH_WORKSESSION_CREATE_OUTBOX";
var RECEIPT_OUTBOX_DISABLE_ENV = "DSH_WORKSESSION_CREATE_OUTBOX_DISABLE";
var RECEIPT_BACKOFF_MS = [30000, 60000, 120000, 300000, 600000];
var RECEIPT_MAX_ATTEMPTS = 40;
var RECEIPT_RETENTION_MS = 86400000;
var RECEIPT_OUTBOX_MAX = 100;
function kindOf(entry) {
  return entry.kind ?? "receipt";
}
function receiptIdOf(sessionId, terminalKey) {
  return `${sessionId}@${terminalKey}`;
}
function defaultOutboxPath(env, home, ledgerPath) {
  const override = (env[RECEIPT_OUTBOX_ENV] ?? "").trim();
  if (override !== "")
    return override;
  if (ledgerPath !== "")
    return join(dirname(ledgerPath), RECEIPT_OUTBOX_FILE);
  const dshHome = (env.DSH_HOME ?? "").trim() === "" ? join(home, ".dsh") : env.DSH_HOME;
  return join(dshHome, "worksession-create", RECEIPT_OUTBOX_FILE);
}
function isReceiptEntry(value) {
  if (typeof value !== "object" || value === null)
    return false;
  const entry = value;
  const status = entry.status;
  return typeof entry.receiptId === "string" && typeof entry.sessionId === "string" && typeof entry.headSeq === "number" && typeof entry.endTime === "number" && (status === "pending" || status === "delivered" || status === "abandoned");
}
var OUTBOX_SLOT = "outbox";
function parseOutbox(path, text) {
  if (text.trim() === "")
    return [];
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed))
    throw new Error(`${path} is not a receipt outbox (expected a JSON array of entries)`);
  return parsed.filter(isReceiptEntry);
}
async function readOutbox(path) {
  const cached = await readThrough(OUTBOX_SLOT, path, (text) => parseOutbox(path, text));
  return cached === undefined ? [] : cached.slice();
}
async function writeOutbox(path, entries) {
  await mkdir(dirname(path), { recursive: true });
  const text = `${JSON.stringify(entries, null, 2)}
`;
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
  await installSlot(OUTBOX_SLOT, path, entries.slice(), Buffer.byteLength(text));
}
var writing = new Map;
async function mutateOutbox(path, mutate, now = Date.now()) {
  const previous = writing.get(path) ?? Promise.resolve();
  const next = previous.then(async () => {
    const current = await readOutbox(path);
    const updated = pruneEntries(mutate(current), now);
    if (JSON.stringify(updated) !== JSON.stringify(current))
      await writeOutbox(path, updated);
    return updated;
  });
  writing.set(path, next.then(() => {
    return;
  }, () => {
    return;
  }));
  return next;
}
function enqueueEntry(entries, entry) {
  const found = entries.find((item) => item.receiptId === entry.receiptId);
  if (found === undefined)
    return [...entries, entry];
  return entries.map((item) => item.receiptId === entry.receiptId ? { ...item, attempts: item.attempts + 1, lastAttemptAt: item.lastAttemptAt ?? entry.createdAt } : item);
}
function closeEntry(entries, sessionId, patch, options = {}) {
  return entries.map((entry) => {
    if (entry.sessionId !== sessionId || entry.status !== "pending")
      return entry;
    if (options.only !== undefined && entry.receiptId !== options.only)
      return entry;
    if (options.keep !== undefined && entry.receiptId === options.keep)
      return entry;
    return { ...entry, ...patch };
  });
}
function pruneEntries(entries, now) {
  const kept = entries.filter((entry) => {
    if (entry.status === "pending")
      return true;
    if (typeof entry.closedAt !== "number")
      return true;
    return now - entry.closedAt < RECEIPT_RETENTION_MS;
  });
  const excess = kept.length - RECEIPT_OUTBOX_MAX;
  if (excess <= 0)
    return kept;
  const droppable = kept.filter((entry) => entry.status !== "pending" && typeof entry.closedAt === "number").sort((a, b) => a.closedAt - b.closedAt);
  const drop = new Set(droppable.slice(0, excess).map((entry) => entry.receiptId));
  return drop.size === 0 ? kept : kept.filter((entry) => !drop.has(entry.receiptId));
}
function retryDelayOf(attempts, backoff = RECEIPT_BACKOFF_MS) {
  const table = backoff.length === 0 ? RECEIPT_BACKOFF_MS : backoff;
  const index = Math.min(Math.max(Math.trunc(attempts), 0), table.length - 1);
  return table[index];
}
function pendingOf(entries, sessionId) {
  return entries.filter((entry) => entry.status === "pending" && (sessionId === undefined || entry.sessionId === sessionId));
}

// src/config.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname as dirname2, join as join2 } from "node:path";
var LAUNCH_OPTIONS_ENV = "DSH_WORKSESSION_CREATE_LAUNCH_OPTIONS";
var LAUNCH_OPTIONS_FILE = "launch-options.json";
var PRESET_DEFAULT_MARK = "auto";
var PRESET_HOST_MARK = "default";
var DEFAULT_TURN_TIMEOUT_MINUTES = 5;
var MAX_TURN_TIMEOUT_MINUTES = Math.floor(2147483647 / 60000);
var DEFAULT_LAUNCH_CONFIG = {
  model: "",
  effort: "",
  permission: "danger-full-access",
  preset: PRESET_DEFAULT_MARK,
  team_mode: false,
  workspace: "",
  folder: "",
  workDir: "",
  allowVariableWorkspace: false,
  turnTimeoutMinutes: DEFAULT_TURN_TIMEOUT_MINUTES
};
var CONFIG_KEYS = new Set(Object.keys(DEFAULT_LAUNCH_CONFIG));
function hostInitialConfig(host) {
  const initial = { ...DEFAULT_LAUNCH_CONFIG };
  if (!host)
    return initial;
  try {
    const selection = host.agentDefaultModel?.currentSelection?.();
    if (selection && typeof selection.provider === "string" && typeof selection.model === "string" && selection.provider.trim() && selection.model.trim()) {
      initial.model = `${selection.provider.trim()}/${selection.model.trim()}`;
    }
    if (selection && typeof selection.reasoningEffort === "string" && selection.reasoningEffort.trim()) {
      initial.effort = selection.reasoningEffort.trim();
    }
  } catch {}
  try {
    const direct = host.permissionPresets?.defaultPreset;
    const fromGetter = typeof direct === "string" && direct.trim() ? direct.trim() : undefined;
    const fromCatalog = fromGetter ?? host.permissionPresets?.catalog?.()?.defaultPreset;
    if (typeof fromCatalog === "string" && fromCatalog.trim())
      initial.permission = fromCatalog.trim();
  } catch {}
  try {
    const team = host.agentTeams?.defaultEnabled;
    if (typeof team === "boolean")
      initial.team_mode = team;
  } catch {}
  return initial;
}
function renderTemplate(config) {
  const body = JSON.stringify({
    model: config.model,
    effort: config.effort,
    permission: config.permission,
    preset: config.preset,
    team_mode: config.team_mode,
    workspace: config.workspace,
    folder: config.folder,
    workDir: config.workDir,
    allowVariableWorkspace: config.allowVariableWorkspace,
    turnTimeoutMinutes: config.turnTimeoutMinutes
  }, null, 2);
  return `// launch-options.json — session.create 的本地启动选项
// 只改值；整行 // 是注释，loader 会剥掉。未知字段、错类型都会让派单失败。
// 本文件首次生成时各字段初值取自宿主「新建会话」的当前默认参数；生成后以本文件为准，宿主默认变化不回写。
//
// model: 空串＝不钉模型，跟随宿主全局默认；要钉就写 "provider/model"。
// effort: 空串＝跟随派活会话；模型未钉时该值不生效。
// permission: 权限档，默认 danger-full-access。
// preset: "auto"＝宿主当前默认预设（缺省）；"default"＝不传，让宿主自己决定；也可以直接写档名
//         （standard/cordis/…）。档名不存在、或被这一单的 required 判定缺能力，都不建会话。
// team_mode: true＝建会话后启用 agent teams。
// allowVariableWorkspace: false（默认）＝调用方不能显式传 workspace/folder，只能用本文件默认落点；
//            true＝允许显式传入，但 folder/workDir 实际落位时必须映射到所属已注册工作区（不建未分组会话）。
// workspace: 空串＝不指定工作区（位置取 folder/workDir）；非空＝工作区 id 或精确路径，
//            会话真正挂入该工作区（出现在项目列表里），folder/workDir 不生效。工作区须先手动建好；
//            要固定到某个工作区（如 work-session），先在 DSH 里创建它。
// folder: 只在 workspace/workDir 为空时生效；写一个已存在的目录路径，落位时会映射到包含它的已注册工作区。
// workDir: 工作会话落点目录；非空＝派出去的工作会话统一落到这里（已存在的目录），优先于 workspace/folder；
//          落位时会映射到包含它的已注册工作区。
// turnTimeoutMinutes: 派单对话（Bot 自己的当前会话）单轮运行超时提醒阈值，单位分钟，默认 ${DEFAULT_TURN_TIMEOUT_MINUTES}；
//          同一轮连续运行超过该值只提醒一次，下一轮重新计时；只 steer 插一句收尾提醒，不自动停；
//          提醒只讲收尾策略：判断/汇报或几步内能收尾的直接做完，做不完写 handoff 交给工作会话；
//          填 0 或留空（空串）＝关闭。修改从下一轮 turn/start 起生效。
//
// required 是 session.create 的单次参数（能力标签数组，如 ["files","bash","subagent"]），
// 它跟着「这一单要什么工具」走，不写进本文件。
${body}
`;
}
function invalid(message) {
  return new SessionCreateError("config-invalid", message);
}
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validateString(value, field, fallback) {
  if (typeof value !== "string")
    throw invalid(`launch-options.json: ${field} 必须是字符串`);
  const trimmed = value.trim();
  return trimmed || fallback;
}
function validateOptionalString(value, field) {
  if (value === undefined)
    return "";
  if (typeof value !== "string")
    throw invalid(`launch-options.json: ${field} 必须是字符串`);
  return value.trim();
}
function validateOptionalBoolean(value, field, fallback) {
  if (value === undefined)
    return fallback;
  if (typeof value !== "boolean")
    throw invalid(`launch-options.json: ${field} 必须是布尔值`);
  return value;
}
function validateTurnTimeoutMinutes(value) {
  if (value === undefined)
    return DEFAULT_TURN_TIMEOUT_MINUTES;
  if (typeof value === "string") {
    if (value.trim() === "")
      return "";
    throw invalid("launch-options.json: turnTimeoutMinutes 必须是非负有限数或空串（0 或留空＝关闭）");
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalid("launch-options.json: turnTimeoutMinutes 必须是非负有限数或空串（0 或留空＝关闭）");
  }
  if (value > MAX_TURN_TIMEOUT_MINUTES) {
    throw invalid(`launch-options.json: turnTimeoutMinutes 不能超过 ${MAX_TURN_TIMEOUT_MINUTES} 分钟（受计时器上限约束）`);
  }
  return value === 0 ? 0 : value;
}
function validateLaunchConfig(value) {
  if (!isPlainObject(value))
    throw invalid("launch-options.json: 顶层必须是对象");
  for (const key of Object.keys(value)) {
    if (!CONFIG_KEYS.has(key))
      throw invalid(`launch-options.json: 未知字段 ${key}`);
  }
  const model = validateString(value.model, "model", "");
  if (model) {
    const slash = model.indexOf("/");
    if (slash <= 0 || slash === model.length - 1) {
      throw invalid("launch-options.json: model 必须是 provider/model");
    }
    if (model.slice(0, slash).trim() !== model.slice(0, slash) || model.slice(slash + 1).trim() !== model.slice(slash + 1)) {
      throw invalid("launch-options.json: model 必须是 provider/model");
    }
  }
  const permission = validateString(value.permission, "permission", DEFAULT_LAUNCH_CONFIG.permission);
  const preset = validateString(value.preset, "preset", DEFAULT_LAUNCH_CONFIG.preset);
  const effort = validateString(value.effort, "effort", "");
  let teamMode = DEFAULT_LAUNCH_CONFIG.team_mode;
  if (value.team_mode !== undefined) {
    if (typeof value.team_mode !== "boolean")
      throw invalid("launch-options.json: team_mode 必须是布尔值");
    teamMode = value.team_mode;
  }
  const workspaceValue = validateOptionalString(value.workspace, "workspace");
  const folderValue = validateOptionalString(value.folder, "folder");
  const workDirValue = validateOptionalString(value.workDir, "workDir");
  const allowVariableWorkspace = validateOptionalBoolean(value.allowVariableWorkspace, "allowVariableWorkspace", false);
  const turnTimeoutMinutes = validateTurnTimeoutMinutes(value.turnTimeoutMinutes);
  return {
    model,
    effort,
    permission,
    preset,
    team_mode: teamMode,
    workspace: workspaceValue,
    folder: folderValue,
    workDir: workDirValue,
    allowVariableWorkspace,
    turnTimeoutMinutes
  };
}
function configPath(options) {
  const env = options.env ?? process.env;
  const override = env[LAUNCH_OPTIONS_ENV]?.trim();
  if (override)
    return override;
  const home = options.home ?? homedir();
  return join2(worksessionCreateDir(env, home), LAUNCH_OPTIONS_FILE);
}
function loadLaunchConfig(options = {}) {
  const path = configPath(options);
  const log = options.log ?? ((message) => console.warn(message));
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = error.code;
    if (code !== "ENOENT")
      throw invalid(`读取 launch-options.json 失败: ${error.message}`);
    const initial = hostInitialConfig(options.host);
    try {
      mkdirSync(dirname2(path), { recursive: true });
      writeFileSync(path, renderTemplate(initial), { encoding: "utf8", flag: "wx" });
      return initial;
    } catch (writeError) {
      const writeCode = writeError.code;
      if (writeCode === "EEXIST") {
        try {
          text = readFileSync(path, "utf8");
        } catch (readError) {
          throw invalid(`读取 launch-options.json 失败: ${readError.message}`);
        }
      } else {
        log(`launch-options.json 模板写入失败，本次用默认值: ${writeError.message}`);
        return { ...DEFAULT_LAUNCH_CONFIG };
      }
    }
  }
  const stripped = text.split(/\r?\n/).filter((line) => !line.trimStart().startsWith("//")).join(`
`);
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (error) {
    throw invalid(`launch-options.json 不是合法 JSON: ${error.message}`);
  }
  return validateLaunchConfig(parsed);
}

// src/preset-surface.ts
var SURFACE_MODULES = {
  files: ["@deepseek-ai/dsh-tool-fs"],
  edit: ["@deepseek-ai/dsh-tool-fs"],
  write: ["@deepseek-ai/dsh-tool-fs"],
  search: ["@deepseek-ai/dsh-tool-fs-search"],
  bash: ["@deepseek-ai/dsh-tool-bash", "@deepseek-ai/dsh-tool-bash-persistent", "@deepseek-ai/dsh-tool-pwsh", "@deepseek-ai/dsh-tool-pwsh-persistent"],
  subagent: ["@deepseek-ai/dsh-tool-subagent", "@deepseek-ai/dsh-tool-subagent-control"],
  workflow: ["@deepseek-ai/dsh-tool-workflow", "@deepseek-ai/dsh-workflow-ptc"],
  skill: ["@deepseek-ai/dsh-tool-skill", "@deepseek-ai/dsh-skill-filesystem"],
  web: ["@deepseek-ai/dsh-tool-web"],
  document: ["@deepseek-ai/dsh-tool-document"],
  cordis: ["@deepseek-ai/dsh-tool-cordis", "@deepseek-ai/dsh-tool-registry-ptc"],
  plugins: ["@deepseek-ai/dsh-plugin-manager/tools", "@deepseek-ai/dsh-plugin-market/tools"],
  todo: ["@deepseek-ai/dsh-tool-todo"],
  jobs: ["@deepseek-ai/dsh-tool-jobs"],
  schedule: ["@deepseek-ai/dsh-tool-schedule"],
  present: ["@deepseek-ai/dsh-tool-present"],
  ask: ["@deepseek-ai/dsh-tool-ask-user"],
  plan: ["@deepseek-ai/dsh-plan-mode", "@deepseek-ai/dsh-tool-registry-ptc"],
  mcp: ["@deepseek-ai/dsh-mcp-client"]
};
var TOOL_MODULES = {
  read: ["@deepseek-ai/dsh-tool-fs"],
  write: ["@deepseek-ai/dsh-tool-fs"],
  edit: ["@deepseek-ai/dsh-tool-fs"],
  glob: ["@deepseek-ai/dsh-tool-fs-search"],
  grep: ["@deepseek-ai/dsh-tool-fs-search"],
  bash: ["@deepseek-ai/dsh-tool-bash", "@deepseek-ai/dsh-tool-bash-persistent", "@deepseek-ai/dsh-tool-pwsh", "@deepseek-ai/dsh-tool-pwsh-persistent"],
  task: ["@deepseek-ai/dsh-tool-subagent"],
  subagent: ["@deepseek-ai/dsh-tool-subagent"],
  web_search: ["@deepseek-ai/dsh-tool-web"],
  web_fetch: ["@deepseek-ai/dsh-tool-web"],
  cordis_inspect: ["@deepseek-ai/dsh-tool-cordis"],
  todo: ["@deepseek-ai/dsh-tool-todo"],
  job_list: ["@deepseek-ai/dsh-tool-jobs"],
  schedule_view: ["@deepseek-ai/dsh-tool-schedule"],
  present: ["@deepseek-ai/dsh-tool-present"],
  ask_user_question: ["@deepseek-ai/dsh-tool-ask-user"]
};
var MCP_PREFIX = "mcp__";
function parseRequired(required) {
  const capabilities = [];
  const unknown = [];
  for (const raw of required) {
    const entry = raw.trim();
    if (entry === "")
      continue;
    if (isKnownSurface(entry) || entry.startsWith("@") || entry.startsWith(MCP_PREFIX)) {
      capabilities.push(entry);
      continue;
    }
    unknown.push(entry);
  }
  return { capabilities, unknown };
}
function isKnownSurface(entry) {
  return Object.prototype.hasOwnProperty.call(SURFACE_MODULES, entry) || Object.prototype.hasOwnProperty.call(TOOL_MODULES, entry);
}
function hitsSurface(entry, declaredNames) {
  if (entry.startsWith(MCP_PREFIX))
    return false;
  const candidates = SURFACE_MODULES[entry] ?? TOOL_MODULES[entry];
  if (candidates !== undefined)
    return declaredNames.some((name) => candidates.includes(name));
  return declaredNames.some((name) => name === entry || name.startsWith(`${entry}/`));
}
function missingSurfaces(required, declaredNames) {
  return parseRequired(required).capabilities.filter((entry) => !hitsSurface(entry, declaredNames));
}
async function loadPresetDocuments(registry) {
  const source = registry;
  const listed = typeof source?.list === "function" ? await source.list() : undefined;
  if (listed === undefined || !Array.isArray(listed))
    return { documents: [], readable: false };
  const documents = [];
  for (const entry of listed) {
    const id = typeof entry?.id === "string" ? entry.id : undefined;
    if (id === undefined)
      continue;
    let raw;
    try {
      raw = typeof source?.readDocument === "function" ? await source.readDocument(id) : undefined;
    } catch {
      raw = undefined;
    }
    documents.push(toDocument(id, raw));
  }
  return { documents, readable: documents.some((doc) => doc.plugins !== undefined) };
}
function toDocument(id, raw) {
  const record = raw;
  const document = { id };
  if (typeof record?.description === "string")
    document.description = record.description;
  if (typeof record?.builtin === "boolean")
    document.builtin = record.builtin;
  if (Array.isArray(record?.plugins)) {
    document.plugins = record.plugins.map((item) => item).filter((item) => item !== undefined && item !== null).map((item) => ({ ...typeof item.id === "string" ? { id: item.id } : {}, ...typeof item.name === "string" ? { name: item.name } : {} }));
    return document;
  }
  if (typeof record?.content === "string") {
    const names = declaredModulesOfYaml(record.content);
    if (names.length > 0)
      document.plugins = names.map((name) => ({ name }));
  }
  return document;
}
function declaredModulesOfYaml(text) {
  const lines = text.split(/\r?\n/);
  let base = -1;
  for (const line of lines) {
    const m = /^([ \t]*)plugins:[ \t]*$/.exec(line);
    if (m !== null) {
      base = m[1].length;
      break;
    }
  }
  if (base < 0) {
    for (const line of lines) {
      if (line.trim() === "" || /^[ \t]*#/.test(line))
        continue;
      const m = /^([ \t]*)- /.exec(line);
      if (m !== null) {
        base = m[1].length;
        break;
      }
    }
  }
  if (base < 0)
    return [];
  const names = [];
  let opened = false;
  let current = {};
  const flush = () => {
    if (opened) {
      const name = current.name ?? current.id;
      if (name !== undefined && name !== "" && !names.includes(name))
        names.push(name);
    }
    opened = false;
    current = {};
  };
  for (const line of lines) {
    if (line.trim() === "" || /^[ \t]*#/.test(line))
      continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= base) {
      flush();
      continue;
    }
    const trimmed = line.trimStart();
    if (/^-[ \t]+/.test(trimmed))
      flush();
    const body = trimmed.replace(/^-[ \t]*/, "");
    const nameMatch = /^name:[ \t]*'?([^'\n]+?)'?[ \t]*$/.exec(body);
    if (nameMatch !== null) {
      current.name = nameMatch[1];
      opened = true;
      continue;
    }
    const idMatch = /^id:[ \t]*'?([^'\n]+?)'?[ \t]*$/.exec(body);
    if (idMatch !== null) {
      current.id = idMatch[1];
      opened = true;
    }
  }
  flush();
  return names;
}
function declaredNamesOf(doc) {
  return (doc.plugins ?? []).map((plugin) => plugin.name ?? plugin.id ?? "").filter((name) => name !== "");
}

// src/core.ts
var WORKSESSION_IDENTITY_SERVICE = "worksession-identity";
var SUBAGENTS_SERVICE = "subagents";
var AGENTS_SERVICE = "agents";
var PROMPT_TIMEOUT_MS = 30000;
var HISTORY_TIMEOUT_MS = 20000;
var SUBAGENT_LIST_TIMEOUT_MS = 20000;
var SESSION_OPTION_TIMEOUT_MS = 1e4;
var MESSAGE_TIMEOUT_MS = 1e4;
var MESSAGE_CLIP = 2000;
var CONCLUSION_LINE_CLIP = 200;
var MESSAGES_MAX = 200;
var MESSAGES_DEFAULT = 40;
function pickService(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct !== undefined && direct !== null)
      return direct;
  } catch {}
  try {
    return ctx?.get?.(name);
  } catch {
    return;
  }
}
function resolveServices(ctx) {
  return {
    get: (name) => safeGet(ctx, name),
    tools: pickService(ctx, "tools"),
    sessionController: pickService(ctx, "sessionController"),
    sessionTitle: pickService(ctx, "sessionTitle"),
    workspaceRegistry: pickService(ctx, "workspaceRegistry"),
    agentPresets: pickService(ctx, "agentPresets"),
    commands: pickService(ctx, "commands"),
    approval: pickService(ctx, "approval"),
    permissionPresets: pickService(ctx, "permissionPresets"),
    agentTeams: pickService(ctx, "agentTeams"),
    agentDefaultModel: pickService(ctx, "agentDefaultModel"),
    subagents: pickService(ctx, SUBAGENTS_SERVICE),
    agents: pickService(ctx, AGENTS_SERVICE)
  };
}
function safeGet(ctx, name) {
  try {
    return ctx?.get?.(name);
  } catch {
    return;
  }
}

class SessionCreateError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "SessionCreateError";
    this.code = code;
  }
}
function reasonOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function preflight(ctx) {
  const missing = [];
  if (typeof ctx?.tools?.register !== "function")
    missing.push("tools.register");
  if (typeof ctx?.sessionController?.create !== "function")
    missing.push("sessionController.create");
  if (typeof ctx?.sessionController?.prompt !== "function")
    missing.push("sessionController.prompt");
  if (typeof ctx?.sessionController?.resolveAgent !== "function")
    missing.push("sessionController.resolveAgent");
  if (typeof ctx?.sessionTitle?.rename !== "function")
    missing.push("sessionTitle.rename");
  if (typeof ctx?.workspaceRegistry?.get !== "function")
    missing.push("workspaceRegistry.get");
  if (typeof ctx?.workspaceRegistry?.archiveSession !== "function")
    missing.push("workspaceRegistry.archiveSession");
  return missing;
}
function preflightRead(ctx) {
  const missing = [];
  if (typeof ctx?.sessionController?.resolveAgent !== "function")
    missing.push("sessionController.resolveAgent");
  if (typeof ctx?.sessionController?.events !== "function")
    missing.push("sessionController.events");
  return missing;
}
function preflightOptions(ctx) {
  const missing = [];
  if (typeof ctx?.agentPresets?.list !== "function")
    missing.push("agentPresets.list");
  if (typeof ctx?.commands?.execute !== "function")
    missing.push("commands.execute");
  return missing;
}
function validate(args) {
  const title = (args?.title ?? "").trim();
  const prompt = (args?.prompt ?? "").trim();
  const folder = args?.folder?.trim() || undefined;
  const workspace = args?.workspace?.trim() || undefined;
  if (title === "")
    throw new SessionCreateError("missing-title", "a title is required; no Session was made.");
  if (prompt === "")
    throw new SessionCreateError("missing-prompt", "a prompt is required; no Session was made.");
  if (folder !== undefined && workspace !== undefined) {
    throw new SessionCreateError("two-placements", "give either folder or workspace, not both; no Session was made.");
  }
  return { title, prompt, folder, workspace };
}
var RESTRICTIVE_PERMISSIONS = ["read-only", "workspace-write"];
var FULL_PERMISSION = "danger-full-access";
var AUTO_PERMISSION = "auto";
var DENY_ONLY_APPROVAL_POLICY = "never";
function autoPresetState(ctx) {
  const names = ctx.permissionPresets?.names;
  if (!Array.isArray(names))
    return "unknown";
  return names.some((name) => String(name).trim().toLowerCase() === AUTO_PERMISSION) ? "yes" : "no";
}
function resolveDefaultPermission(ctx, options) {
  if (options.permission !== undefined) {
    if (options.permission.toLowerCase() === AUTO_PERMISSION && autoPresetState(ctx) === "no") {
      throw new SessionCreateError("host-missing", "this harness lists no `auto` permission preset (auto review is off or not installed); no Session was made.");
    }
    return;
  }
  if (typeof ctx.commands?.execute !== "function") {
    return "the `permission` option was omitted, launch-options.json kept the built-in default, and this harness has no commands.execute, so no permission preset was set; the Session runs at the host default.";
  }
  options.permission = FULL_PERMISSION;
  return 'the `permission` option was omitted and launch-options.json kept the built-in default, so the Session was opened at "' + FULL_PERMISSION + '".';
}
function normalizeTeamMode(value) {
  if (value === undefined || value === "")
    return;
  if (typeof value === "boolean")
    return value;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "true")
      return true;
    if (trimmed === "false")
      return false;
  }
  throw new SessionCreateError("config-invalid", `team_mode must be true or false; got ${String(value)}`);
}
function normalizeRequires(value) {
  if (value === undefined || value === null)
    return;
  if (!Array.isArray(value)) {
    throw new SessionCreateError("requires-invalid", `requires must be an array of strings; got ${shortOf(value)}. No Session was made.`);
  }
  const items = [];
  for (const raw of value) {
    if (typeof raw !== "string") {
      throw new SessionCreateError("requires-invalid", `requires must contain only strings; got ${shortOf(raw)}. No Session was made.`);
    }
    const entry = raw.trim();
    if (entry !== "")
      items.push(entry);
  }
  return items.length === 0 ? undefined : items;
}
function readOptions(args) {
  const preset = args?.preset?.trim() || undefined;
  const model = args?.model?.trim() || undefined;
  const effort = args?.effort?.trim() || undefined;
  const teamMode = normalizeTeamMode(args?.team_mode);
  const permission = args?.permission?.trim() || undefined;
  const requires = normalizeRequires(args?.requires);
  return {
    ...preset === undefined ? {} : { preset },
    ...requires === undefined ? {} : { requires },
    ...model === undefined ? {} : { model },
    ...permission === undefined ? {} : { permission },
    ...effort === undefined ? {} : { effort },
    ...teamMode === undefined ? {} : { team_mode: teamMode }
  };
}
function mergeLaunchConfig(options, config) {
  if (options.model === undefined && config.model !== "")
    options.model = config.model;
  if (options.effort === undefined && config.effort !== "")
    options.effort = config.effort;
  if (options.permission === undefined && config.permission !== FULL_PERMISSION) {
    options.permission = config.permission;
  }
  let presetFromConfig = false;
  if (options.preset === undefined && config.preset !== PRESET_DEFAULT_MARK) {
    options.preset = config.preset;
    presetFromConfig = true;
  }
  if (options.team_mode === undefined && config.team_mode)
    options.team_mode = true;
  if (options.workspace === undefined && options.folder === undefined) {
    if (config.workDir !== "")
      options.folder = config.workDir;
    else if (config.workspace !== "")
      options.workspace = config.workspace;
    else if (config.folder !== "")
      options.folder = config.folder;
  }
  return { presetFromConfig };
}
async function guardAgyPreset(controller, options, dispatcherSessionId) {
  const provider = options.model !== undefined ? parseModelRef(options.model).provider : (await dispatcherModelRef(controller, dispatcherSessionId))?.provider;
  if (provider === "agy" && options.preset !== undefined && options.preset !== "standard" && options.preset !== PRESET_HOST_MARK) {
    return { presetInput: "standard", overriddenFrom: options.preset };
  }
  return { presetInput: options.preset };
}
async function isFolder(path) {
  try {
    return (await stat2(path)).isDirectory();
  } catch {
    return false;
  }
}
function normalizePathForMatch(input) {
  let s = input.trim().replace(/[\\\/]+/g, "/");
  if (s === "/")
    return "/";
  if (s.length === 3 && s[1] === ":" && s[2] === "/")
    return s.toLowerCase();
  s = s.replace(/\/+$/, "");
  return s.toLowerCase();
}
function isPathInsideOrEqual(parentPath, childPath) {
  const parent = normalizePathForMatch(parentPath);
  const child = normalizePathForMatch(childPath);
  if (child === parent)
    return true;
  const prefix = parent.endsWith("/") ? parent : parent + "/";
  return child.startsWith(prefix);
}
function workspaceDirectoryOf(registry, entry) {
  const legacy = typeof entry?.path === "string" ? entry.path.trim() : "";
  if (legacy !== "")
    return legacy;
  const environmentId = typeof entry?.defaultEnvironmentId === "string" ? entry.defaultEnvironmentId.trim() : "";
  if (environmentId === "")
    return "";
  const environments = registry?.environments;
  if (environments === undefined || typeof environments.mainDirectory !== "function")
    return "";
  try {
    const directory = environments.mainDirectory(environmentId);
    return typeof directory === "string" ? directory.trim() : "";
  } catch {
    return "";
  }
}
function findOwningWorkspace(registry, folderPath) {
  let entries;
  try {
    const listed = registry?.list?.();
    entries = Array.isArray(listed) ? listed : [];
  } catch {
    return;
  }
  let best;
  let bestLen = -1;
  for (const entry of entries) {
    const wsPath = workspaceDirectoryOf(registry, entry);
    if (wsPath === "")
      continue;
    if (!isPathInsideOrEqual(wsPath, folderPath))
      continue;
    const normalized = normalizePathForMatch(wsPath);
    if (normalized.length > bestLen) {
      best = entry;
      bestLen = normalized.length;
    }
  }
  return best;
}
async function resolvePlacement(ctx, folder, workspace) {
  if (folder !== undefined) {
    if (!await isFolder(folder)) {
      throw new SessionCreateError("folder-missing", `"${folder}" is not an existing folder; no Session was made.`);
    }
    const owner = findOwningWorkspace(ctx.workspaceRegistry, folder);
    if (!owner) {
      throw new SessionCreateError("folder-outside-workspace", `"${folder}" is not inside any registered DSH workspace; no Session was made.`);
    }
    const targetId2 = owner.id;
    if (typeof targetId2 !== "string" || targetId2 === "") {
      throw new SessionCreateError("folder-outside-workspace", `"${folder}" matched a DSH workspace but that workspace gave no id; no Session was made.`);
    }
    const label = owner.title ?? targetId2;
    return { placement: { workspaceId: targetId2 }, text: `workspace ${label} (mapped from folder ${folder})` };
  }
  const wanted = workspace;
  const registry = ctx.workspaceRegistry;
  const direct = registry.get?.(wanted);
  const found = direct ?? await registry.resolveByPath?.(wanted);
  if (!found) {
    throw new SessionCreateError("workspace-unknown", `no DSH workspace matches "${wanted}"; no Session was made.`);
  }
  const targetId = found.id;
  if (typeof targetId !== "string" || targetId === "") {
    throw new SessionCreateError("workspace-unknown", `the DSH workspace matched "${wanted}" but gave no id; no Session was made.`);
  }
  return { placement: { workspaceId: targetId }, text: `workspace ${found.title ?? targetId}` };
}
async function archiveQuietly(ctx, sessionId) {
  try {
    await ctx.workspaceRegistry?.archiveSession?.(sessionId, { stopActivity: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
function shortOf(value) {
  if (typeof value === "string")
    return value;
  if (value === undefined)
    return "undefined";
  if (value === null)
    return "null";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
async function resolvePreset(ctx, preset) {
  const presets = ctx.agentPresets;
  if (typeof presets?.list !== "function") {
    throw new SessionCreateError("host-missing", "this harness has no agentPresets.list, so `preset` could not be checked. No Session was made.");
  }
  const entries = await presets.list();
  const all = Array.isArray(entries) ? entries : [];
  const ids = all.map((entry) => entry?.id).filter((id) => typeof id === "string");
  const found = all.find((entry) => entry?.id === preset);
  if (found === undefined) {
    const available = ids.length === 0 ? "(the harness reported none)" : ids.join(", ");
    throw new SessionCreateError("preset-unknown", `no agent preset "${preset}" on this harness (available: ${available}). No Session was made.`);
  }
  if (found.broken !== undefined) {
    const available = ids.length === 0 ? "(the harness reported none)" : ids.join(", ");
    throw new SessionCreateError("preset-broken", `the agent preset "${preset}" is broken on this harness (${shortOf(found.broken)}); available: ${available}. No Session was made.`);
  }
  return preset;
}
var PRESET_BASIS = {
  tool: "本次调用显式传入",
  config: "launch-options.json 的 preset",
  "auto-host-default": "auto，取宿主当前默认档",
  "auto-fallback": "auto，宿主默认档未设置，兜底 standard",
  "host-default": "未传 preset，宿主自决，落座 standard"
};
function presetNoteOf(effectivePreset, source, overriddenFrom) {
  const basis = PRESET_BASIS[source];
  if (overriddenFrom !== undefined) {
    return `agy 会话强制 standard（原档 ${overriddenFrom} 已覆盖；依据：${basis}）`;
  }
  return `preset: ${effectivePreset}（依据：${basis}）`;
}
function hostDefaultPresetOf(ctx) {
  try {
    const value = ctx.agentPresets?.defaultId;
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  } catch {
    return;
  }
}
async function selectPreset(ctx, options, presetFromConfig) {
  if (options.preset === undefined) {
    const hostDefault = hostDefaultPresetOf(ctx);
    if (hostDefault === undefined)
      return { effectivePreset: "standard", source: "auto-fallback" };
    return { effectivePreset: await resolvePreset(ctx, hostDefault), source: "auto-host-default" };
  }
  if (options.preset === PRESET_HOST_MARK)
    return { effectivePreset: "standard", source: "host-default" };
  return { effectivePreset: await resolvePreset(ctx, options.preset), source: presetFromConfig ? "config" : "tool" };
}
async function assertRequiredSurfaces(ctx, required, effectivePreset) {
  if (required === undefined || required.length === 0)
    return;
  const labels = Object.keys(SURFACE_MODULES).join(", ");
  const { capabilities, unknown } = parseRequired(required);
  if (unknown.length > 0) {
    throw new SessionCreateError("requires-unknown", `requires has entries this plugin cannot check: ${unknown.map((item) => `"${item}"`).join(", ")}. Use a capability label (${labels}), a package name (@scope/pkg), or a DSH tool name. No Session was made.`);
  }
  const loaded = await loadPresetDocuments(ctx.agentPresets);
  if (!loaded.readable) {
    throw new SessionCreateError("preset-surface-unreadable", `this harness does not expose agent preset declarations (agentPresets.readDocument / inspectCompositions are missing, or gave no plugin list), so \`requires\` cannot be checked for "${effectivePreset}". No Session was made.`);
  }
  const doc = loaded.documents.find((item) => item.id === effectivePreset);
  const declared = doc === undefined ? [] : declaredNamesOf(doc);
  const missing = missingSurfaces(capabilities, declared);
  if (missing.length === 0)
    return;
  const names = missing.map((item) => `"${item}"`).join(", ");
  const declaredText = doc === undefined ? "the host gave no declaration for this preset" : declared.length === 0 ? "(the declaration lists no plugin modules)" : declared.join(", ");
  const mcpText = missing.some((item) => item.startsWith(MCP_PREFIX) || item === "mcp") ? " An MCP tool is not part of a preset declaration (MCP servers are mounted at the profile level), so no preset can provide it: drop that entry from `requires`, or pick a preset that declares the capability you need." : "";
  throw new SessionCreateError("preset-surface-missing", `the agent preset "${effectivePreset}" cannot provide ${names}: ${declaredText}. Capability labels this plugin can check: ${labels}.${mcpText} No Session was made.`);
}
function commandVerdict(outcome) {
  const result = outcome?.result;
  const kind = result?.kind;
  if (kind === "success")
    return { ok: true };
  if (kind === "error") {
    return { ok: false, reason: typeof result?.text === "string" && result.text !== "" ? result.text : "the host rejected the command" };
  }
  return { ok: false, reason: `unrecognized command result (kind=${shortOf(kind)}; raw=${shortOf(outcome).slice(0, 300)})` };
}
async function applyPermission(ctx, controller, sessionId, permission, signal, timeoutMs) {
  const commands = ctx.commands;
  if (typeof commands?.execute !== "function") {
    throw new SessionCreateError("host-missing", "this harness has no commands.execute, so `permission` was not applied.");
  }
  const agent = (await controller.resolveAgent?.(sessionId))?.agent;
  if (agent === undefined) {
    throw new SessionCreateError("options-failed", "the Session was made but it could not be reached to set its permission (session unavailable).");
  }
  const outcome = await commands.execute(agent, `/permission ${permission}`, [], signal ?? AbortSignal.timeout(timeoutMs ?? SESSION_OPTION_TIMEOUT_MS));
  const verdict = commandVerdict(outcome);
  if (!verdict.ok) {
    throw new SessionCreateError("options-failed", `the host refused the permission "${permission}": ${verdict.reason}`);
  }
  return agent;
}
async function assertDenyOnlyWritable(controller, dispatcherSessionId) {
  if (dispatcherSessionId === undefined)
    return;
  let agent;
  try {
    agent = (await controller.resolveAgent?.(dispatcherSessionId))?.agent;
  } catch {
    return;
  }
  const session = agent?.session;
  if (session !== undefined && typeof session.append !== "function") {
    throw new SessionCreateError("host-missing", "this harness exposes no session.append, so a restrictive dispatch cannot be made deny-only. No Session was made.");
  }
}
async function applyDenyOnly(agent) {
  const session = agent?.session;
  if (typeof session?.append !== "function") {
    throw new SessionCreateError("host-missing", "this harness exposes no session.append, so this dispatch cannot be made deny-only.");
  }
  try {
    session.append("approval/policy", { policy: DENY_ONLY_APPROVAL_POLICY });
  } catch (error) {
    throw new SessionCreateError("options-failed", `the Session was made but its approval policy could not be set to "${DENY_ONLY_APPROVAL_POLICY}" (${reasonOf(error)}).`);
  }
  return DENY_ONLY_APPROVAL_POLICY;
}
async function applyTeamMode(ctx, controller, sessionId) {
  const teams = ctx.agentTeams;
  if (teams === undefined || typeof teams.setEnabled !== "function") {
    throw new SessionCreateError("host-missing", "this harness has no agentTeams.setEnabled, so team_mode could not be applied.");
  }
  const agent = (await controller.resolveAgent?.(sessionId))?.agent;
  if (agent === undefined) {
    throw new SessionCreateError("options-failed", "the Session was made but it could not be reached to enable agent teams (session unavailable).");
  }
  try {
    await teams.setEnabled(agent, true);
  } catch (error) {
    throw new SessionCreateError("options-failed", `the Session was made but agent teams could not be enabled (${reasonOf(error)}).`);
  }
}
async function recordFailedDispatch(ledgerPath, record) {
  try {
    await appendDispatch(ledgerPath, {
      sessionId: record.sessionId,
      title: record.title,
      placement: record.placement,
      dispatchedAt: Date.now(),
      promptHead: record.promptHead,
      ...record.preset === undefined ? {} : { preset: record.preset },
      ...record.permission === undefined ? {} : { permission: record.permission },
      ...record.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: record.presetOverriddenFrom },
      ...record.team_mode === undefined ? {} : { team_mode: record.team_mode },
      ...record.dispatcherSessionId === undefined ? {} : { dispatcherSessionId: record.dispatcherSessionId },
      ...record.dispatcherRef === undefined ? {} : { dispatcherRef: record.dispatcherRef },
      ...record.returnTo === undefined ? {} : { returnTo: record.returnTo },
      failed: record.failure
    });
    return;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
async function dispatcherModelRef(controller, dispatcherSessionId) {
  if (dispatcherSessionId === undefined)
    return;
  try {
    const resolved = await controller.resolveAgent?.(dispatcherSessionId);
    if (!resolved || "error" in resolved || !resolved.agent)
      return;
    const session = resolved.agent.session;
    const config = session?.requestHeader?.()?.config;
    if (config === undefined || typeof config.provider !== "string" || typeof config.model !== "string") {
      return;
    }
    return {
      provider: config.provider,
      model: config.model,
      ...config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }
    };
  } catch {
    return;
  }
}
function parseModelRef(ref) {
  const cut = ref.indexOf("/");
  const provider = cut === -1 ? "" : ref.slice(0, cut).trim();
  const model = cut === -1 ? "" : ref.slice(cut + 1).trim();
  if (provider === "" || model === "") {
    throw new SessionCreateError("model-invalid", `"${ref}" is not a model written as "provider/model"; no Session was made.`);
  }
  return { provider, model };
}
async function createSessionIn(ctx, args, opts = {}) {
  let targetDispatcherSessionId = opts.dispatcherSessionId;
  let returnToRef;
  let returnToSessionId;
  if (args.return_to !== undefined && args.return_to.trim() !== "") {
    const raw = args.return_to.trim();
    const identity = identityOfCtx(ctx);
    const resolved = identity !== undefined ? identity.resolveReturnTarget(raw) : resolveReturnTargetLiteral(raw);
    if (resolved === undefined) {
      throw new SessionCreateError("unknown-return-target", `unknown return_to target "${raw}": not a Bot id/name/alias in state.json, and not a "session-…" id.`);
    }
    targetDispatcherSessionId = resolved.sessionId;
    returnToRef = resolved.botName ?? raw;
    returnToSessionId = resolved.sessionId;
  }
  const dispatcherRef = targetDispatcherSessionId === undefined ? undefined : identityOfCtx(ctx)?.resolveDispatchingBot(targetDispatcherSessionId)?.botId;
  const missing = preflight(ctx);
  if (missing.length > 0) {
    throw new SessionCreateError("host-missing", `this harness is missing ${missing.join(", ")}; no Session was made.`);
  }
  const { title, prompt, folder, workspace } = validate(args);
  const options = readOptions(args);
  if (workspace !== undefined)
    options.workspace = workspace;
  if (folder !== undefined)
    options.folder = folder;
  const launchConfig = loadLaunchConfig({
    env: opts.env ?? process.env,
    home: opts.home ?? homedir2(),
    host: {
      agentDefaultModel: ctx.agentDefaultModel,
      permissionPresets: ctx.permissionPresets,
      agentPresets: ctx.agentPresets,
      agentTeams: ctx.agentTeams
    }
  });
  if (!launchConfig.allowVariableWorkspace && (folder !== undefined || workspace !== undefined)) {
    throw new SessionCreateError("workspace-override-disabled", "explicit workspace/folder is disabled by allowVariableWorkspace=false; no Session was made.");
  }
  const merged = mergeLaunchConfig(options, launchConfig);
  const placementWorkspace = options.workspace;
  const placementFolder = options.folder;
  if (placementWorkspace === undefined && placementFolder === undefined) {
    throw new SessionCreateError("no-placement", "give exactly one of folder or workspace; no Session was made.");
  }
  const permissionNote = resolveDefaultPermission(ctx, options);
  const chosen = await selectPreset(ctx, options, merged.presetFromConfig);
  const controller = ctx.sessionController;
  const presetGate = await guardAgyPreset(controller, options, targetDispatcherSessionId);
  if (presetGate.overriddenFrom !== undefined)
    options.presetOverriddenFrom = presetGate.overriddenFrom;
  const autoLanded = chosen.source === "auto-host-default";
  const preset = presetGate.overriddenFrom === undefined ? options.preset === undefined && !autoLanded ? undefined : chosen.effectivePreset : await resolvePreset(ctx, presetGate.presetInput ?? "standard");
  const effectivePreset = preset ?? chosen.effectivePreset;
  const presetSource = chosen.source;
  const presetNote = presetNoteOf(effectivePreset, presetSource, presetGate.overriddenFrom);
  await assertRequiredSurfaces(ctx, options.requires, effectivePreset);
  if (options.permission !== undefined && typeof ctx.commands?.execute !== "function") {
    throw new SessionCreateError("host-missing", "this harness has no commands.execute, so `permission` could not be applied. No Session was made.");
  }
  if (options.permission === AUTO_PERMISSION && ctx.approval === undefined) {
    throw new SessionCreateError("host-missing", "this harness has no approval service, so an `auto` dispatch cannot be made deny-only. No Session was made.");
  }
  const restrictiveRequested = options.permission !== undefined && RESTRICTIVE_PERMISSIONS.includes(options.permission.toLowerCase());
  if (restrictiveRequested) {
    await assertDenyOnlyWritable(controller, targetDispatcherSessionId);
  }
  const { placement, text } = await resolvePlacement(ctx, placementFolder, placementWorkspace);
  const explicit = options.model === undefined ? undefined : parseModelRef(options.model);
  const created = await controller.create?.({ ...placement, agentPreset: effectivePreset });
  const sessionId = created?.sessionId;
  if (typeof sessionId !== "string" || sessionId === "") {
    throw new SessionCreateError("no-session-id", "the host returned no session id; nothing was written.");
  }
  const ledgerPath = opts.ledger ?? defaultLedgerPath();
  let renamed = true;
  try {
    const resolved = await controller.resolveAgent?.(sessionId);
    if (!resolved || "error" in resolved) {
      throw new Error(resolved?.error?.message ?? "session unavailable");
    }
    await ctx.sessionTitle?.rename?.(resolved.agent?.session, title);
  } catch {
    renamed = false;
  }
  const dispatcherModel = explicit !== undefined && options.effort === undefined ? await dispatcherModelRef(controller, targetDispatcherSessionId) : undefined;
  const resolvedEffort = options.effort ?? dispatcherModel?.reasoningEffort;
  let model;
  let modelNote;
  if (explicit !== undefined) {
    model = `${explicit.provider}/${explicit.model}`;
    try {
      if (controller.selectModel === undefined)
        throw new Error("the host exposes no selectModel");
      await controller.selectModel({
        sessionId,
        provider: explicit.provider,
        model: explicit.model,
        ...resolvedEffort === undefined ? {} : { reasoningEffort: resolvedEffort }
      });
    } catch (error) {
      modelNote = `the Session model was NOT pinned to ${model} (${reasonOf(error)}); it may fall back to the host default model — check its model before it spends anything.`;
    }
  } else {
    const defaultRef = await dispatcherModelRef(controller, sessionId);
    if (defaultRef !== undefined) {
      model = `${defaultRef.provider}/${defaultRef.model}`;
    }
  }
  let approvalPolicy;
  if (options.permission !== undefined) {
    try {
      const agent = await applyPermission(ctx, controller, sessionId, options.permission, opts.signal, opts.timeoutMs);
      if (options.permission === AUTO_PERMISSION || restrictiveRequested)
        approvalPolicy = await applyDenyOnly(agent);
    } catch (error) {
      const archived = await archiveQuietly(ctx, sessionId);
      const tail = archived.ok ? `the Session ${sessionId} was archived.` : `the Session ${sessionId} may still be in the session list (archiving it failed: ${archived.reason}).`;
      const failure = error instanceof Error ? error.message : String(error);
      const ledgerNote = await recordFailedDispatch(ledgerPath, {
        sessionId,
        title,
        placement: text,
        promptHead: headOf(prompt, 200),
        failure,
        ...effectivePreset === "standard" && options.preset === undefined ? {} : { preset: effectivePreset },
        ...options.permission === undefined ? {} : { permission: options.permission },
        ...options.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: options.presetOverriddenFrom },
        ...targetDispatcherSessionId === undefined ? {} : { dispatcherSessionId: targetDispatcherSessionId },
        ...dispatcherRef === undefined ? {} : { dispatcherRef },
        ...returnToRef === undefined ? {} : { returnTo: returnToRef }
      });
      const note = ledgerNote === undefined ? ` It was recorded in the dispatch ledger (${ledgerPath}) so it can be found later.` : ` The dispatch ledger could not record it either (${ledgerNote}); keep this id by hand.`;
      const code = error instanceof SessionCreateError ? error.code : "options-failed";
      throw new SessionCreateError(code, `the Session was made but its permission was not applied (${reasonOf(error)}); ${tail}${note}`);
    }
  }
  if (options.team_mode === true) {
    try {
      await applyTeamMode(ctx, controller, sessionId);
    } catch (error) {
      const archived = await archiveQuietly(ctx, sessionId);
      const tail = archived.ok ? `the Session ${sessionId} was archived.` : `the Session ${sessionId} may still be in the session list (archiving it failed: ${archived.reason}).`;
      const failure = error instanceof Error ? error.message : String(error);
      const ledgerNote = await recordFailedDispatch(ledgerPath, {
        sessionId,
        title,
        placement: text,
        promptHead: headOf(prompt, 200),
        failure,
        ...effectivePreset === "standard" && options.preset === undefined ? {} : { preset: effectivePreset },
        ...options.permission === undefined ? {} : { permission: options.permission },
        ...options.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: options.presetOverriddenFrom },
        team_mode: true,
        ...targetDispatcherSessionId === undefined ? {} : { dispatcherSessionId: targetDispatcherSessionId },
        ...dispatcherRef === undefined ? {} : { dispatcherRef },
        ...returnToRef === undefined ? {} : { returnTo: returnToRef }
      });
      const note = ledgerNote === undefined ? ` It was recorded in the dispatch ledger (${ledgerPath}) so it can be found later.` : ` The dispatch ledger could not record it either (${ledgerNote}); keep this id by hand.`;
      const code = error instanceof SessionCreateError ? error.code : "options-failed";
      throw new SessionCreateError(code, `the Session was made but team_mode could not be applied (${reasonOf(error)}); ${tail}${note}`);
    }
  }
  const applied = {
    ...preset === undefined ? {} : { preset },
    ...options.permission === undefined ? {} : { permission: options.permission },
    ...options.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: options.presetOverriddenFrom },
    ...approvalPolicy === undefined ? {} : { approvalPolicy },
    ...model === undefined ? {} : { model },
    ...options.effort === undefined ? {} : { effort: options.effort },
    ...options.team_mode === undefined ? {} : { team_mode: options.team_mode }
  };
  try {
    await controller.prompt?.({
      requestId: randomUUID(),
      sessionId,
      mode: "queue",
      content: [{ type: "text", text: promptWithReceiptFormat(prompt) }]
    }, opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? PROMPT_TIMEOUT_MS));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const archived = await archiveQuietly(ctx, sessionId);
    const tail = archived.ok ? `the Session ${sessionId} was archived.` : `the Session ${sessionId} may still be in the session list (archiving it failed: ${archived.reason}).`;
    throw new SessionCreateError("prompt-failed", `the Session was made but the prompt did not go through (${reason}); ${tail}`);
  }
  let ledgerError;
  try {
    await appendDispatch(ledgerPath, {
      sessionId,
      title,
      placement: text,
      dispatchedAt: Date.now(),
      promptHead: headOf(prompt, 200),
      ...applied.preset === undefined ? {} : { preset: applied.preset },
      ...applied.permission === undefined ? {} : { permission: applied.permission },
      ...applied.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: applied.presetOverriddenFrom },
      ...applied.approvalPolicy === undefined ? {} : { approvalPolicy: applied.approvalPolicy },
      ...applied.model === undefined ? {} : { model: applied.model },
      ...applied.effort === undefined ? {} : { effort: applied.effort },
      ...applied.team_mode === undefined ? {} : { team_mode: applied.team_mode },
      ...targetDispatcherSessionId === undefined ? {} : { dispatcherSessionId: targetDispatcherSessionId },
      ...dispatcherRef === undefined ? {} : { dispatcherRef },
      ...returnToRef === undefined ? {} : { returnTo: returnToRef }
    });
  } catch (error) {
    ledgerError = error instanceof Error ? error.message : String(error);
  }
  return {
    sessionId,
    title,
    placement: text,
    renamed,
    ...applied,
    presetNote,
    ledgerPath,
    ...permissionNote === undefined ? {} : { permissionNote },
    ...modelNote === undefined ? {} : { modelNote },
    ...ledgerError === undefined ? {} : { ledgerError },
    ...returnToRef === undefined ? {} : { returnTo: returnToRef },
    ...returnToSessionId === undefined ? {} : { returnToSessionId }
  };
}
function resolveReturnTargetLiteral(ref) {
  const trimmed = (ref ?? "").trim();
  if (trimmed === "") {
    throw new SessionCreateError("invalid-return-to", "return_to must not be empty.");
  }
  if (trimmed.startsWith("session-"))
    return { sessionId: trimmed };
  throw new SessionCreateError("unknown-return-target", `unknown return_to target "${trimmed}": this build resolves only explicit session ids ("session-…"). Install a worksession-identity adapter to resolve Bot names or aliases.`);
}
function identityOfCtx(ctx) {
  try {
    return ctx?.get?.(WORKSESSION_IDENTITY_SERVICE);
  } catch {
    return;
  }
}
function botLabelOf(botId, botName) {
  if (botName !== undefined && botName !== "")
    return botName;
  return botId ?? "the dispatching Session";
}
function legacyReceiptTarget(record) {
  const sessionId = typeof record?.dispatcherSessionId === "string" ? record.dispatcherSessionId : "";
  return { sessionId, botKnown: false, authoritative: false, source: "legacy" };
}
var LEDGER_FILE = "dispatched-sessions.jsonl";
function worksessionCreateDir(env = process.env, home = homedir2()) {
  const root = (env.DSH_HOME ?? "").trim() || join3(home, ".dsh");
  return join3(root, "worksession-create");
}
function defaultLedgerPath(env = process.env, home = homedir2()) {
  const explicit = (env.DSH_WORKSESSION_CREATE_LEDGER ?? "").trim();
  if (explicit !== "")
    return explicit;
  return join3(worksessionCreateDir(env, home), LEDGER_FILE);
}
function headOf(text, max) {
  if (text.length <= max)
    return text;
  return text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max);
}
var ledgerWriting = new Map;
async function withLedgerLock(ledgerPath, task) {
  const previous = ledgerWriting.get(ledgerPath) ?? Promise.resolve();
  const next = previous.then(task);
  ledgerWriting.set(ledgerPath, next.then(() => {
    return;
  }, () => {
    return;
  }));
  return next;
}
var LEDGER_SLOT = "ledger";
function parseLedger(text) {
  const bySession = new Map;
  for (const line of text.split(`
`)) {
    if (line.trim() === "")
      continue;
    try {
      const record = JSON.parse(line);
      if (typeof record?.sessionId !== "string" || record.sessionId === "")
        continue;
      bySession.set(record.sessionId, record);
    } catch {}
  }
  const records = [...bySession.values()];
  records.sort((a, b) => (Number(a.dispatchedAt) || 0) - (Number(b.dispatchedAt) || 0));
  return { records, index: new Map(records.map((record) => [record.sessionId, record])) };
}
function putRecordInSlot(slot, record) {
  const existing = slot.index.get(record.sessionId);
  if (existing === undefined) {
    slot.records.push(record);
  } else {
    const position = slot.records.indexOf(existing);
    if (position >= 0)
      slot.records[position] = record;
  }
  slot.records.sort((a, b) => (Number(a.dispatchedAt) || 0) - (Number(b.dispatchedAt) || 0));
  slot.index.set(record.sessionId, record);
}
var pendingMarks = new Map;
var ledgerTicks = new Map;
var ledgerBootstrapped = new Set;
var MARK_FLUSH_ENV = "DSH_WORKSESSION_CREATE_MARK_FLUSH_MS";
var DEFAULT_MARK_FLUSH_MS = 600;
var MARK_FLUSH_MIN_MS = 100;
var MARK_FLUSH_MAX_MS = 5000;
function markFlushMs(env = process.env) {
  const raw = (env[MARK_FLUSH_ENV] ?? "").trim();
  if (raw === "")
    return DEFAULT_MARK_FLUSH_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed))
    return DEFAULT_MARK_FLUSH_MS;
  return Math.min(MARK_FLUSH_MAX_MS, Math.max(MARK_FLUSH_MIN_MS, Math.trunc(parsed)));
}
function unrefTimer(handle) {
  handle.unref?.();
}
function armLedgerTick(ledgerPath) {
  if (ledgerTicks.has(ledgerPath))
    return;
  const handle = setTimeout(() => {
    ledgerTicks.delete(ledgerPath);
    runLedgerMaintenance(ledgerPath).catch((error) => {
      console.warn(`[dsh-worksession-create] the ledger maintenance tick for ${ledgerPath} failed (${reasonOf(error)}).`);
    });
  }, markFlushMs());
  unrefTimer(handle);
  ledgerTicks.set(ledgerPath, handle);
}
async function flushMarksLocked(ledgerPath) {
  const queue = pendingMarks.get(ledgerPath);
  if (queue === undefined || queue.size === 0)
    return;
  const value = peekSlot(LEDGER_SLOT, ledgerPath);
  const key = peekSlotKey(LEDGER_SLOT, ledgerPath);
  const batch = [...queue.entries()];
  const records = batch.map(([, record]) => value?.index.get(record.sessionId) ?? record);
  const text = records.map((record) => `${JSON.stringify(record)}
`).join("");
  try {
    await appendFile(ledgerPath, text, "utf8");
  } catch (error) {
    console.warn(`[dsh-worksession-create] ${queue.size} ledger mark(s) could not be written to ${ledgerPath} (${reasonOf(error)}); they stay queued for the next flush.`);
    armLedgerTick(ledgerPath);
    return;
  }
  for (const [sessionId, record] of batch) {
    if (queue.get(sessionId) === record)
      queue.delete(sessionId);
  }
  if (queue.size === 0)
    pendingMarks.delete(ledgerPath);
  if (value !== undefined && key !== undefined) {
    await installSlot(LEDGER_SLOT, ledgerPath, value, key.size + Buffer.byteLength(text));
  } else {
    await readLedger(ledgerPath);
  }
}
async function trimLedgerOnTick(ledgerPath) {
  try {
    await withLedgerLock(ledgerPath, () => trimLedgerLocked(ledgerPath));
  } catch (error) {
    console.warn(`[dsh-worksession-create] the dispatch ledger ${ledgerPath} could not be trimmed (${reasonOf(error)}).`);
  }
}
async function runLedgerMaintenance(ledgerPath) {
  await withLedgerLock(ledgerPath, () => flushMarksLocked(ledgerPath));
  ledgerBootstrapped.add(ledgerPath);
  await readLedger(ledgerPath);
  const value = peekSlot(LEDGER_SLOT, ledgerPath);
  if (value === undefined || value.index.size <= LEDGER_MAX_SESSIONS)
    return;
  await trimLedgerOnTick(ledgerPath);
}
async function appendDispatch(ledgerPath, record) {
  await withLedgerLock(ledgerPath, async () => {
    await mkdir2(dirname3(ledgerPath), { recursive: true });
    const line = `${JSON.stringify(record)}
`;
    const value = peekSlot(LEDGER_SLOT, ledgerPath);
    const key = peekSlotKey(LEDGER_SLOT, ledgerPath);
    await appendFile(ledgerPath, line, "utf8");
    if (value !== undefined && key !== undefined) {
      putRecordInSlot(value, record);
      await installSlot(LEDGER_SLOT, ledgerPath, value, key.size + Buffer.byteLength(line));
    }
  });
  if (!ledgerBootstrapped.has(ledgerPath))
    armLedgerTick(ledgerPath);
  else if ((peekSlot(LEDGER_SLOT, ledgerPath)?.index.size ?? 0) > LEDGER_MAX_SESSIONS)
    armLedgerTick(ledgerPath);
}
async function readLedger(ledgerPath) {
  try {
    const value = await readThrough(LEDGER_SLOT, ledgerPath, parseLedger);
    return value === undefined ? [] : value.records.slice();
  } catch (error) {
    if (error?.code === "ENOENT")
      return [];
    throw new SessionCreateError("ledger-unreadable", `the dispatch ledger ${ledgerPath} exists but could not be read (${reasonOf(error)}).`);
  }
}
var LEDGER_MAX_SESSIONS = 100;
var LEDGER_MIN_DEADLINE_SAMPLES = 5;
async function trimLedgerLocked(ledgerPath, options = {}) {
  const maxSessions = options.maxSessions ?? LEDGER_MAX_SESSIONS;
  const minSamples = options.minDeadlineSamples ?? LEDGER_MIN_DEADLINE_SAMPLES;
  const records = await readLedger(ledgerPath);
  if (records.length === 0)
    return { outcome: "skipped", sessions: 0 };
  const hasSample = (record) => {
    const from = Number(record.dispatchedAt);
    const to = Number(record.notifiedAt);
    return Number.isFinite(from) && Number.isFinite(to) && to > from;
  };
  const outboxPath = defaultOutboxPath(process.env, homedir2(), ledgerPath);
  let protectedIds = new Set;
  try {
    protectedIds = new Set((await readOutbox(outboxPath)).map((entry) => entry.sessionId));
  } catch {}
  if (records.length <= maxSessions) {
    return { outcome: "skipped", sessions: records.length };
  }
  const ordered = [...records].reverse();
  const keep = new Set;
  for (const record of ordered) {
    if (keep.size >= maxSessions)
      break;
    keep.add(record.sessionId);
  }
  for (const record of ordered) {
    if (protectedIds.has(record.sessionId))
      keep.add(record.sessionId);
  }
  const sampleCount = () => records.filter((record) => keep.has(record.sessionId) && hasSample(record)).length;
  for (const record of ordered) {
    if (sampleCount() >= minSamples)
      break;
    if (hasSample(record))
      keep.add(record.sessionId);
  }
  const keptRecords = records.filter((record) => keep.has(record.sessionId));
  const text = keptRecords.map((record) => JSON.stringify(record)).join(`
`) + `
`;
  await mkdir2(dirname3(ledgerPath), { recursive: true });
  const tmp = ledgerPath + "." + process.pid + ".tmp";
  await writeFile2(tmp, text, "utf8");
  await rename2(tmp, ledgerPath);
  const keptValue = { records: keptRecords, index: new Map(keptRecords.map((record) => [record.sessionId, record])) };
  await installSlot(LEDGER_SLOT, ledgerPath, keptValue, Buffer.byteLength(text));
  const owes = records.filter((record) => !keep.has(record.sessionId) && !Number.isFinite(record.notifiedAt) && (record.dispatcherSessionId ?? "") !== "" && record.dispatcherSessionId !== record.sessionId);
  if (owes.length > 0 && (process.env[RECEIPT_OUTBOX_DISABLE_ENV] ?? "").trim() !== "1") {
    const closedAt = Date.now();
    const closed = owes.map((record) => ({
      receiptId: receiptIdOf(record.sessionId, record.dispatchedAt),
      sessionId: record.sessionId,
      headSeq: record.dispatchedAt,
      dispatcherSessionId: record.dispatcherSessionId,
      ...record.returnTo === undefined ? {} : { returnTo: record.returnTo },
      mark: "",
      endTime: record.dispatchedAt,
      status: "abandoned",
      attempts: 0,
      createdAt: closedAt,
      closedAt,
      abandonedReason: "record-gone"
    }));
    const settle = (entries, entry) => enqueueEntry(closeEntry(entries, entry.sessionId, { status: "abandoned", abandonedReason: "superseded", closedAt }, { keep: entry.receiptId }), entry);
    try {
      await mutateOutbox(outboxPath, (entries) => closed.reduce(settle, entries), closedAt);
    } catch (error) {
      console.warn(`[dsh-worksession-create] ${closed.length} record-gone receipt(s) for trimmed ledger rows could not be written to the receipt outbox (${reasonOf(error)}).`);
    }
  }
  return { outcome: "trimmed", sessions: keptRecords.length };
}
async function markRead(ledgerPath, sessionId, seq, at = Date.now()) {
  await readLedger(ledgerPath);
  const slot = peekSlot(LEDGER_SLOT, ledgerPath);
  const record = slot?.index.get(sessionId);
  if (slot === undefined || record === undefined)
    return false;
  queueMark(ledgerPath, slot, { ...record, lastReadSeq: seq, lastReadAt: at });
  return true;
}
function queueMark(ledgerPath, slot, record) {
  putRecordInSlot(slot, record);
  let queue = pendingMarks.get(ledgerPath);
  if (queue === undefined) {
    queue = new Map;
    pendingMarks.set(ledgerPath, queue);
  }
  queue.set(record.sessionId, record);
  armLedgerTick(ledgerPath);
}
async function markNotified(ledgerPath, sessionId, at = Date.now()) {
  await readLedger(ledgerPath);
  const slot = peekSlot(LEDGER_SLOT, ledgerPath);
  const record = slot?.index.get(sessionId);
  if (slot === undefined || record === undefined)
    return false;
  queueMark(ledgerPath, slot, { ...record, notifiedAt: at });
  return true;
}
function blockText(content) {
  if (!Array.isArray(content))
    return "";
  return content.filter((block) => {
    const b = block;
    return b?.type === "text" && typeof b.text === "string";
  }).map((block) => block.text).join(`
`).trim();
}
function clipText(text) {
  if (text.length <= MESSAGE_CLIP)
    return text;
  return `${text.slice(0, MESSAGE_CLIP)}… (cut; ${text.length} characters in all)`;
}
function renderTranscript(events) {
  let turn;
  let headSeq = 0;
  const ended = new Set;
  const messages = [];
  for (const raw of events) {
    const event = raw;
    if (event === null || typeof event !== "object")
      continue;
    if (typeof event.seq === "number" && Number.isInteger(event.seq))
      headSeq = Math.max(headSeq, event.seq);
    if (event.type === "turn/start") {
      const n = event.data?.turn;
      if (typeof n === "number" && Number.isInteger(n))
        turn = n;
      continue;
    }
    if (event.type === "turn/end") {
      const n = event.data?.turn;
      if (typeof n === "number" && Number.isInteger(n))
        ended.add(n);
      continue;
    }
    if (event.type === "user/message") {
      const source = event.data?.source;
      if (source?.kind !== "user")
        continue;
      const text = blockText(event.data?.content);
      if (text === "")
        continue;
      messages.push({ role: "user", text: clipText(text), seq: event.seq ?? 0, time: event.time ?? 0 });
      continue;
    }
    if (event.type === "assistant/message") {
      const message = event.data?.message;
      const text = blockText(message?.content);
      if (text === "")
        continue;
      messages.push({ role: "assistant", text: clipText(text), seq: event.seq ?? 0, time: event.time ?? 0 });
    }
  }
  const status = turn === undefined ? "not-started" : ended.has(turn) ? "idle" : "running";
  return { status, turn, headSeq, messages };
}
async function readSessionIn(ctx, args = {}, opts = {}) {
  const missing = preflightRead(ctx);
  if (missing.length > 0) {
    throw new SessionCreateError("host-missing", `this harness cannot read a Session's history: it is missing ${missing.join(", ")}.`);
  }
  const ledgerPath = opts.ledger ?? defaultLedgerPath();
  const sessionId = (args.sessionId ?? "").trim();
  if (sessionId === "") {
    throw new SessionCreateError("no-session", "give a session id: sessionId is required and cannot be omitted.");
  }
  let fromLedger;
  let ledgerError;
  try {
    fromLedger = (await readLedger(ledgerPath)).find((record) => record.sessionId === sessionId);
  } catch (error) {
    ledgerError = reasonOf(error);
  }
  const controller = ctx.sessionController;
  const resolved = await controller.resolveAgent?.(sessionId);
  if (!resolved || "error" in resolved || resolved.agent?.session === undefined || resolved.agent.session === null) {
    throw new SessionCreateError("session-unknown", `no Session "${sessionId}" is known to this harness${resolved?.error?.message ? ` (${resolved.error.message})` : ""}.`);
  }
  const seq = Number(resolved.agent.session.seq);
  if (!Number.isFinite(seq)) {
    throw new SessionCreateError("session-no-seq", `the harness gave no sequence number for Session "${sessionId}"; nothing was read.`);
  }
  const last = clamp(args.last ?? MESSAGES_DEFAULT, 1, MESSAGES_MAX);
  let page;
  try {
    page = await controller.events?.({ address: { kind: "session", sessionId }, throughSeq: seq - 1, maxMessages: last }, opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? HISTORY_TIMEOUT_MS));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SessionCreateError("read-failed", `the harness would not give Session "${sessionId}" back (${reason}).`);
  }
  if (page === undefined) {
    throw new SessionCreateError("read-failed", `the harness returned nothing for Session "${sessionId}".`);
  }
  const rendered = renderTranscript((page.records ?? []).map((record) => record?.event));
  const headSeq = Math.max(seq - 1, rendered.headSeq);
  const newEvents = fromLedger?.lastReadSeq === undefined ? undefined : Math.max(0, headSeq - fromLedger.lastReadSeq);
  const hostStatus = resolved.agent?.status;
  const status = hostStatus === "running" ? "running" : hostStatus === "idle" ? "idle" : rendered.status;
  const statusFrom = hostStatus === "running" || hostStatus === "idle" ? "host" : "transcript";
  if (opts.markRead !== false && ledgerError === undefined) {
    try {
      await markRead(ledgerPath, sessionId, headSeq);
    } catch (error) {
      ledgerError = reasonOf(error);
    }
  }
  return {
    ...rendered,
    status,
    statusFrom,
    headSeq,
    sessionId,
    hasMore: page.hasMore === true,
    ...fromLedger?.title === undefined ? {} : { title: fromLedger.title },
    ...fromLedger?.placement === undefined ? {} : { placement: fromLedger.placement },
    ...fromLedger?.dispatchedAt === undefined ? {} : { dispatchedAt: fromLedger.dispatchedAt },
    ...fromLedger?.lastReadSeq === undefined ? {} : { lastReadSeq: fromLedger.lastReadSeq },
    ...newEvents === undefined ? {} : { newEvents },
    ...ledgerError === undefined ? {} : { ledgerError }
  };
}
function preflightMessage(ctx) {
  const missing = [];
  if (typeof ctx?.sessionController?.resolveAgent !== "function")
    missing.push("sessionController.resolveAgent");
  if (typeof ctx?.sessionController?.prompt !== "function")
    missing.push("sessionController.prompt");
  return missing;
}
function validateMessage(args) {
  const sessionId = (args?.sessionId ?? "").trim();
  const message = (args?.message ?? "").trim();
  if (sessionId === "")
    throw new SessionCreateError("missing-session-id", "a sessionId is required; nothing was sent.");
  if (message === "")
    throw new SessionCreateError("missing-message", "a message is required; nothing was sent.");
  return { sessionId, message };
}
async function messageSessionIn(ctx, args = {}, opts = {}) {
  const missing = preflightMessage(ctx);
  if (missing.length > 0) {
    throw new SessionCreateError("host-missing", `this harness cannot send into a Session: it is missing ${missing.join(", ")}. Nothing was sent.`);
  }
  const { sessionId, message } = validateMessage(args);
  const controller = ctx.sessionController;
  const ledgerPath = opts.ledger ?? defaultLedgerPath();
  let title;
  let placement;
  let ledgerError;
  let record;
  try {
    record = (await readLedger(ledgerPath)).find((entry) => entry.sessionId === sessionId);
    title = record?.title;
    placement = record?.placement;
  } catch (error) {
    ledgerError = reasonOf(error);
  }
  const resolved = await controller.resolveAgent?.(sessionId);
  if (!resolved || "error" in resolved || resolved.agent?.session === undefined || resolved.agent.session === null) {
    throw new SessionCreateError("session-unknown", `no Session "${sessionId}" is known to this harness${resolved?.error?.message ? ` (${resolved.error.message})` : ""}; nothing was sent.`);
  }
  const hostStatus = resolved.agent?.status;
  const targetState = hostStatus === "running" ? "running" : hostStatus === "idle" ? "idle" : "unreported";
  const mode = targetState === "idle" ? "queue" : "steer";
  let outcome;
  try {
    outcome = await controller.prompt?.({
      requestId: randomUUID(),
      sessionId,
      mode,
      content: [{ type: "text", text: message }]
    }, opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? MESSAGE_TIMEOUT_MS));
  } catch (error) {
    throw new SessionCreateError("message-failed", `the message did not go into Session "${sessionId}" (${reasonOf(error)}); nothing was delivered.`);
  }
  if (outcome === false) {
    throw new SessionCreateError("message-refused", `the harness refused the message for Session "${sessionId}"; nothing was delivered.`);
  }
  return { sessionId, mode, targetState, ...title === undefined ? {} : { title }, ...placement === undefined ? {} : { placement }, ...ledgerError === undefined ? {} : { ledgerError } };
}
async function listDispatchedIn(ctx, args = {}, opts = {}) {
  const ledgerPath = opts.ledger ?? defaultLedgerPath();
  const limit = clamp(args.limit ?? 5, 1, 20);
  const caller = args.all === true ? undefined : dispatcherSessionOf(opts.exec);
  const records = (await readLedger(ledgerPath)).filter((record) => caller === undefined || record.dispatcherSessionId === caller).slice(-limit).reverse();
  const lines = [];
  for (const record of records) {
    try {
      const transcript = await readSessionIn(ctx, { sessionId: record.sessionId, last: 6 }, { ...opts, ledger: ledgerPath, markRead: false });
      lines.push({
        record,
        status: transcript.status,
        headSeq: transcript.headSeq,
        ...transcript.newEvents === undefined ? {} : { newEvents: transcript.newEvents }
      });
    } catch (error) {
      lines.push({ record, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ledgerPath, lines };
}
function clamp(value, min, max) {
  const n = Number.isFinite(value) ? Math.round(value) : min;
  return Math.min(Math.max(n, min), max);
}
var SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
function stamp(time) {
  if (!Number.isFinite(time) || time <= 0)
    return "?";
  const d = new Date(time + SHANGHAI_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
var QUIET_WINDOW_MS = 120000;
var COMPLETED_REASON = "completed";
var NOTIFY_TIMEOUT_MS = 1e4;
var LAST_MESSAGE_PAGE = 8;
async function lastAssistantReply(controller, sessionId, seq) {
  if (typeof controller.events !== "function") {
    return { error: "this harness has no sessionController.events, so its last assistant message cannot be read" };
  }
  const at = Number(seq);
  if (!Number.isFinite(at)) {
    return { error: "the harness gave no sequence number for it, so its last assistant message cannot be read" };
  }
  let page;
  try {
    page = await controller.events({ address: { kind: "session", sessionId }, throughSeq: at - 1, maxMessages: LAST_MESSAGE_PAGE }, AbortSignal.timeout(HISTORY_TIMEOUT_MS));
  } catch (error) {
    return { error: `its last assistant message could not be read (${reasonOf(error)})` };
  }
  if (page === undefined) {
    return { error: "the harness returned nothing for it, so its last assistant message cannot be read" };
  }
  const events = (page.records ?? []).map((record) => record?.event);
  for (let index = events.length - 1;index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "assistant/message")
      continue;
    const message = event.data?.message;
    const text = blockText(message?.content);
    if (text === "")
      continue;
    const messageSeq = Number(event.seq);
    return { text, seq: Number.isFinite(messageSeq) ? messageSeq : Math.max(0, at - 1) };
  }
  return { error: "no assistant message with text was found among its last events" };
}
async function lastAssistantText(controller, sessionId, seq) {
  const reply = await lastAssistantReply(controller, sessionId, seq);
  return "error" in reply ? reply : { text: reply.text };
}
function dispatcherSessionOf(exec) {
  const id = exec?.agent?.session?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}
var MAX_RECEIPT_BODY_CHARS = 12000;
var RECEIPT_DETAILS_MARKER = "[DISPATCH DETAILS]";
var RECEIPT_FORMAT_NOTE = [
  "【最终回复格式（插件自动附上，回执按此取材）】",
  `你的最终回复请按「结论与下一步动作在前 → 单独一行 ${RECEIPT_DETAILS_MARKER} → 过程/细节」组织：第一段给结论、关键数字/证据与派单方接下来要做的动作；然后单独一行写 ${RECEIPT_DETAILS_MARKER}（ASCII，独占一行，行首行尾可有空白；行内出现或写在代码块里不算标志行）；标志之后只放过程、改动明细与测试日志。`,
  `完成回执只把 ${RECEIPT_DETAILS_MARKER} 之前的文本发给派单方，标志与之后的内容留在会话转录里（read_session_transcript 可读回）。不写标志、或标志之前没有非空内容时，整段最终回复都按原口径进回执（超过 12000 字符截断）。`
].join(`
`);
var RECEIPT_FORMAT_NOTE_SENTINEL = "【最终回复格式";
function promptWithReceiptFormat(prompt) {
  if (prompt.includes(RECEIPT_FORMAT_NOTE_SENTINEL))
    return prompt;
  return `${prompt}

${RECEIPT_FORMAT_NOTE}`;
}
function receiptBodyOf(conclusion) {
  const text = conclusion ?? "";
  const lines = text.split(/\r\n|\r|\n/);
  let inFence = false;
  for (let index = 0;index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~"))
      inFence = !inFence;
    if (inFence || trimmed !== RECEIPT_DETAILS_MARKER)
      continue;
    const before = lines.slice(0, index).join(`
`).trimEnd();
    return before !== "" ? before : text.trim();
  }
  return text.trim();
}
var ENDING_UNKNOWN = "unknown";
function clipEndingKind(kind) {
  const trimmed = kind.trim();
  if (trimmed === "")
    return ENDING_UNKNOWN;
  return trimmed.length <= 40 ? trimmed : trimmed.slice(0, 40);
}
function endingMarkOf(ending) {
  return `[DISPATCH ENDED: ${clipEndingKind(ending)}]`;
}
var ENDING_SENTENCES = {
  aborted: "the turn was aborted (the user or the host stopped it)",
  interrupted: "the host restarted while the turn was running, so it never finished",
  error: "the harness reported an error",
  blocked: "the turn parked waiting on an approval or an answer",
  "max-tokens": "the turn ran out of context (max-tokens)",
  [ENDING_UNKNOWN]: "the host reported no reason at all"
};
function receiptText(record, sessionId, endTime, mark = "", turn, reason, conclusion, ending) {
  const title = typeof record?.title === "string" && record.title !== "" ? record.title : "(untitled)";
  const last = `turn ${turn === undefined ? "?" : turn}${reason === undefined ? "" : `, reason: ${reason}`}`;
  const head = `[Dispatch receipt · ${title}]${mark === "" ? "" : ` ${mark}`} · session ${sessionId} · ended ${stamp(endTime)} (${last})`;
  if (ending !== undefined) {
    const kind = clipEndingKind(ending);
    const why = ENDING_SENTENCES[kind] ?? `the host ended the turn with reason "${kind}", which this plugin does not recognize (treated as an abnormal end)`;
    const partialLine = firstContentLine(conclusion);
    const partial = partialLine === "" ? "" : `last output (may be partial): ${clipConclusionLine(partialLine)}`;
    const nextSteps = kind === "blocked" ? `这条会话停在等审批或答问：批下来宿主可能自己接着跑，别急着重派；可用 read_session_transcript 读回该会话的原文（单条最多显示前 ${MESSAGE_CLIP} 字符并标出总长度）。` : `结局已终：这条会话不会自己继续——要续跑用 session_message 续投这个会话，或重新派一次；可用 read_session_transcript 读回该会话的原文（单条最多显示前 ${MESSAGE_CLIP} 字符并标出总长度）。`;
    return [
      head,
      `This dispatch did not finish: ${why}.`,
      partial,
      nextSteps
    ].filter((line) => line !== "").join(`
`);
  }
  const body = receiptBodyOf(conclusion);
  if (body === "") {
    return `${head}
This dispatch ended normally, but its last assistant reply could not be read or was empty (session ${sessionId}); use read_session_transcript to check it.`;
  }
  if (body.length > MAX_RECEIPT_BODY_CHARS) {
    return `${head}
${body.slice(0, MAX_RECEIPT_BODY_CHARS)}
...(truncated, ${body.length} chars total; call read_session_transcript to read back this Session's messages: each message shows at most its first ${MESSAGE_CLIP} characters and its total length)`;
  }
  return `${head}
${body}`;
}
function firstContentLine(conclusion) {
  for (const raw of (conclusion ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("```"))
      continue;
    const stripped = line.replace(/^[\s\u3000#>*+\-|]+/, "").trim();
    if (stripped !== "")
      return stripped;
  }
  return "";
}
function clipConclusionLine(line) {
  return line.length <= CONCLUSION_LINE_CLIP ? line : `${line.slice(0, CONCLUSION_LINE_CLIP - 1)}…`;
}
function createDispatchNotifier(deps = {}) {
  const ledgerPath = deps.ledger ?? defaultLedgerPath();
  const quietMs = deps.quietMs ?? QUIET_WINDOW_MS;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(() => {
    fn();
  }, ms));
  const clearTimer = deps.clearTimer ?? ((handle2) => clearTimeout(handle2));
  const log = deps.log ?? ((line) => console.warn(`[dsh-worksession-create] ${line}`));
  const outboxPath = deps.outboxPath ?? defaultOutboxPath(deps.env ?? process.env, deps.home ?? homedir2(), ledgerPath);
  const outboxOff = ((deps.env ?? process.env)[RECEIPT_OUTBOX_DISABLE_ENV] ?? "").trim() === "1";
  const backoff = deps.backoffMs ?? RECEIPT_BACKOFF_MS;
  const maxAttempts = deps.maxAttempts ?? RECEIPT_MAX_ATTEMPTS;
  const pending = new Map;
  const notified = new Set;
  const endingSent = new Set;
  let retryHandle;
  let retryAt = Number.POSITIVE_INFINITY;
  const attemptLedger = new Map;
  let lane = Promise.resolve();
  function attemptsOf(entry) {
    return Math.max(entry.attempts, attemptLedger.get(entry.receiptId) ?? 0);
  }
  async function closeOutbox(sessionId, patch, options = {}) {
    try {
      await mutateOutbox(outboxPath, (entries) => closeEntry(entries, sessionId, patch, options), now());
    } catch (error) {
      log(`the receipt outbox could not be updated while closing the receipt for ${sessionId} (${reasonOf(error)}).`);
    }
  }
  async function closeReceiptOfTurn(sessionId, endTime, patch) {
    let only;
    try {
      const entries = await readOutbox(outboxPath);
      const mine = entries.filter((entry) => entry.sessionId === sessionId && kindOf(entry) === "receipt" && entry.status === "pending" && entry.endTime === endTime);
      only = mine.reduce((best, entry) => best === undefined || entry.createdAt > best.createdAt ? entry : best, undefined)?.receiptId;
    } catch {
      only = undefined;
    }
    await closeOutbox(sessionId, patch, only === undefined ? { only: receiptIdOf(sessionId, endTime) } : { only });
  }
  async function endingStillOwed(sessionId, endTime) {
    if (outboxOff)
      return "open";
    try {
      const entries = await readOutbox(outboxPath);
      const mine = entries.find((entry) => entry.receiptId === receiptIdOf(sessionId, endTime) && kindOf(entry) === "receipt");
      return mine !== undefined && mine.status === "pending" ? "open" : "closed";
    } catch {
      return "unreadable";
    }
  }
  function disarmRetry() {
    if (retryHandle !== undefined) {
      clearTimer(retryHandle);
      retryHandle = undefined;
    }
    retryAt = Number.POSITIVE_INFINITY;
  }
  function armRetry(delay) {
    if (!Number.isFinite(delay) || delay < 0)
      return;
    if (retryHandle !== undefined && retryAt <= delay)
      return;
    disarmRetry();
    retryAt = delay;
    retryHandle = setTimer(async () => {
      retryHandle = undefined;
      retryAt = Number.POSITIVE_INFINITY;
      await reconcile();
    }, Math.max(1, delay));
  }
  async function armFromOutbox(readEntries) {
    let entries;
    if (readEntries !== undefined) {
      entries = readEntries;
    } else {
      try {
        entries = await readOutbox(outboxPath);
      } catch (error) {
        log(`the receipt outbox could not be read, so no retry was scheduled (${reasonOf(error)}).`);
        return;
      }
    }
    const owed = pendingOf(entries);
    if (owed.length === 0) {
      disarmRetry();
      return;
    }
    let next = Number.POSITIVE_INFINITY;
    const receipts = owed.filter((entry) => kindOf(entry) === "receipt");
    if (receipts.length > 0) {
      const attempts = receipts.reduce((most, entry) => Math.max(most, attemptsOf(entry)), 0);
      next = Math.min(next, retryDelayOf(attempts, backoff));
    }
    armRetry(next);
  }
  async function lookupRecord(sessionId) {
    try {
      const record = (await readLedger(ledgerPath)).find((record2) => record2.sessionId === sessionId);
      return record === undefined ? { found: false, unreadable: false } : { found: true, record };
    } catch (error) {
      log(`the dispatch ledger could not be read, so no delivery decision was made for ${sessionId} (${reasonOf(error)}).`);
      return { found: false, unreadable: true };
    }
  }
  async function recordOf(sessionId) {
    const lookup = await lookupRecord(sessionId);
    return lookup.found ? lookup.record : undefined;
  }
  async function turnStillLatest(controller, sessionId, turn, endTime, seq) {
    if (typeof controller.events !== "function")
      return true;
    const at = Number(seq);
    let page;
    try {
      page = await controller.events({ address: { kind: "session", sessionId }, ...Number.isFinite(at) ? { throughSeq: at - 1 } : {}, maxMessages: MESSAGES_MAX }, AbortSignal.timeout(HISTORY_TIMEOUT_MS));
    } catch (error) {
      log(`${sessionId}'s event page could not be read (${reasonOf(error)}), so freshness could not be verified.`);
      return true;
    }
    if (page === undefined)
      return true;
    let newestTurn;
    let newestEndTime = 0;
    for (const raw of page.records ?? []) {
      const event = raw?.event;
      if (event === null || typeof event !== "object")
        continue;
      if ((event.type === "turn/start" || event.type === "turn/end") && typeof event.data?.turn === "number") {
        newestTurn = newestTurn === undefined ? event.data.turn : Math.max(newestTurn, event.data.turn);
      }
      if (event.type === "turn/end" && typeof event.time === "number") {
        newestEndTime = Math.max(newestEndTime, event.time);
      }
    }
    if (turn !== undefined && newestTurn !== undefined && newestTurn > turn) {
      log(`${sessionId} has a newer turn (${newestTurn}) than the receipt's turn (${turn}); the old receipt is closed without delivery.`);
      return false;
    }
    if (newestEndTime > endTime) {
      log(`${sessionId} already ended a newer turn after ${endTime}; the old receipt is closed without delivery.`);
      return false;
    }
    return true;
  }
  async function resolveQuietly(controller, sessionId) {
    try {
      return await controller.resolveAgent?.(sessionId);
    } catch (error) {
      log(`the harness would not resolve the Session ${sessionId} (${reasonOf(error)}).`);
      return;
    }
  }
  async function firstBusyChild(sessionId, controller) {
    let children;
    try {
      children = (await readLedger(ledgerPath)).filter((record) => record.dispatcherSessionId === sessionId && record.sessionId !== sessionId);
    } catch (error) {
      log(`the dispatch ledger could not be read while checking whether ${sessionId} is still waiting on its own dispatches (${reasonOf(error)}).`);
      return;
    }
    for (const child of children) {
      const resolved = await resolveQuietly(controller, child.sessionId);
      if (resolved?.agent === undefined)
        continue;
      if (resolved.agent.status !== "idle")
        return child.sessionId;
    }
    return;
  }
  async function subagentGate(sessionId) {
    const service = deps.subagentsOf?.();
    if (service === undefined || typeof service.listDescendants !== "function")
      return { state: "absent" };
    let rows;
    try {
      rows = await service.listDescendants(sessionId, AbortSignal.timeout(SUBAGENT_LIST_TIMEOUT_MS));
    } catch (error) {
      return { state: "unreadable", detail: `its native subagent tree could not be read (${reasonOf(error)})` };
    }
    if (!Array.isArray(rows)) {
      return { state: "unreadable", detail: "its native subagent tree could not be read (the host returned no list)" };
    }
    const agents = deps.agentsOf?.();
    for (const raw of rows) {
      if (raw === null || typeof raw !== "object")
        continue;
      const row = raw;
      if (row.kind === "diagnostic") {
        const reason = typeof row.reason === "string" && row.reason !== "" ? row.reason : "unknown";
        return { state: "unreadable", detail: `one branch of its native subagent tree could not be read (${reason})` };
      }
      if (row.kind !== "child")
        continue;
      const id = row.id;
      if (typeof id !== "string" || id === "") {
        return { state: "unreadable", detail: "its native subagent tree has a member without a Session id" };
      }
      if (agents === undefined || typeof agents.get !== "function") {
        return { state: "unreadable", detail: "this host has no agents registry, so its native subagents cannot be checked for running" };
      }
      let status;
      try {
        status = agents.get(id)?.status;
      } catch (error) {
        return { state: "unreadable", detail: `the status of its native subagent ${id} could not be read (${reasonOf(error)})` };
      }
      if (status === "running")
        return { state: "busy", id };
    }
    return { state: "clear" };
  }
  async function deliver(sessionId, endTime, turn, reason, ending, endingWritten = true) {
    const endingKind = ending === undefined ? undefined : clipEndingKind(ending);
    const isEnding = endingKind !== undefined;
    const receiptId = receiptIdOf(sessionId, endTime);
    const receiptReason = isEnding ? reason ?? endingKind : reason;
    if (isEnding) {
      if (endingSent.has(receiptId))
        return "closed";
      if (endingWritten) {
        const owed = await endingStillOwed(sessionId, endTime);
        if (owed === "closed")
          return "closed";
        if (owed === "unreadable") {
          log(`${sessionId} ended, but the receipt outbox could not be read; the end-of-turn receipt stays pending.`);
          return "pending";
        }
      }
    }
    if (!isEnding && notified.has(sessionId))
      return "closed";
    if (!outboxOff) {
      try {
        const entries = await readOutbox(outboxPath);
        const mine = entries.filter((entry) => entry.sessionId === sessionId && kindOf(entry) === "receipt" && entry.endTime === endTime && (turn === undefined || entry.turn === undefined || entry.turn === turn));
        if (mine.length > 0 && !mine.some((entry) => entry.status === "pending"))
          return "closed";
      } catch {}
    }
    const record = await recordOf(sessionId);
    if (record === undefined)
      return "pending";
    if (!isEnding && typeof record.notifiedAt === "number" && record.notifiedAt >= endTime) {
      await closeReceiptOfTurn(sessionId, endTime, { status: "delivered", closedAt: now(), deliveredAt: record.notifiedAt });
      return "closed";
    }
    const dispatching = deps.identityOf?.()?.resolveReceiptTarget(record) ?? legacyReceiptTarget(record);
    let dispatcher = dispatching.sessionId;
    let authoritative = dispatching.authoritative;
    let botId = dispatching.botId;
    if (dispatcher === "") {
      log(`${sessionId} went quiet, but its ledger line has no dispatcherSessionId (it was dispatched before this feature), so no receipt was sent.`);
      await closeReceiptOfTurn(sessionId, endTime, { status: "abandoned", abandonedReason: "dispatcher-gone", closedAt: now() });
      return "closed";
    }
    if (dispatcher === sessionId) {
      dispatcher = typeof record.dispatcherSessionId === "string" ? record.dispatcherSessionId : "";
      authoritative = false;
      if (dispatcher === "" || dispatcher === sessionId) {
        await closeReceiptOfTurn(sessionId, endTime, { status: "abandoned", abandonedReason: "dispatcher-gone", closedAt: now() });
        return "closed";
      }
    }
    const controller = deps.controllerOf?.();
    if (typeof controller?.resolveAgent !== "function" || typeof controller?.prompt !== "function") {
      log(`${sessionId} went quiet, but this harness has no sessionController.resolveAgent/prompt, so no receipt was sent.`);
      return "pending";
    }
    const resolved = await resolveQuietly(controller, sessionId);
    if (!await turnStillLatest(controller, sessionId, turn, endTime, resolved?.agent?.session?.seq)) {
      await closeReceiptOfTurn(sessionId, endTime, { status: "abandoned", abandonedReason: "superseded", closedAt: now() });
      return "closed";
    }
    try {
      const owed = pendingOf(await readOutbox(outboxPath), sessionId);
      if (owed.some((entry) => kindOf(entry) === "receipt" && entry.endTime > endTime)) {
        await closeReceiptOfTurn(sessionId, endTime, { status: "abandoned", abandonedReason: "superseded", closedAt: now() });
        return "closed";
      }
    } catch {}
    if (!isEnding) {
      if (resolved?.agent?.status !== "idle") {
        log(`${sessionId} went quiet, but the harness does not report it idle (status=${shortOf(resolved?.agent?.status)}), so no receipt was sent.`);
        return "pending";
      }
      const waitingOn = await firstBusyChild(sessionId, controller);
      if (waitingOn !== undefined) {
        log(`${sessionId} went quiet, but the Session it dispatched (${waitingOn}) is not idle, so it is waiting rather than finished; no receipt was sent.`);
        return "pending";
      }
      const native = await subagentGate(sessionId);
      if (native.state === "busy") {
        log(`${sessionId} went quiet, but its native subagent (${native.id}) is still running, so it is waiting rather than finished; no receipt was sent.`);
        return "pending";
      }
      if (native.state === "unreadable") {
        log(`${sessionId} went quiet, but ${native.detail}; no receipt was sent, because a running descendant would make this a false completion.`);
        return "pending";
      }
    }
    const lastText = await lastAssistantText(controller, sessionId, resolved?.agent?.session?.seq);
    const conclusion = "error" in lastText ? undefined : lastText.text;
    let mark = "";
    if (isEnding) {
      mark = endingMarkOf(endingKind);
    } else if (conclusion === undefined) {
      log(`${sessionId} went quiet, but ${lastText.error}; sending a textless normal-ending receipt.`);
    }
    if (!isEnding) {
      const targetSeq = Number(resolved?.agent?.session?.seq);
      const targetHeadSeq = Number.isFinite(targetSeq) ? Math.max(0, targetSeq - 1) : undefined;
      if (typeof record.lastReadSeq === "number" && targetHeadSeq !== undefined && record.lastReadSeq >= targetHeadSeq) {
        notified.add(sessionId);
        try {
          await markNotified(ledgerPath, sessionId, now());
        } catch (error) {
          log(`the receipt for ${sessionId} was suppressed (already read), but the ledger could not record notifiedAt (${reasonOf(error)}).`);
        }
        log(`${sessionId} completed, but its transcript was already read (lastReadSeq=${record.lastReadSeq} >= headSeq=${targetHeadSeq}); receipt suppressed.`);
        await closeReceiptOfTurn(sessionId, endTime, { status: "delivered", closedAt: now(), deliveredAt: now() });
        return "closed";
      }
    }
    let target = await resolveQuietly(controller, dispatcher);
    const identity = deps.identityOf?.();
    if ((target === undefined || target.error !== undefined || target.agent === undefined) && record.returnTo && identity !== undefined) {
      try {
        const reResolved = identity.resolveReturnTarget(record.returnTo);
        if (reResolved !== undefined && reResolved.sessionId && reResolved.sessionId !== dispatcher) {
          dispatcher = reResolved.sessionId;
          authoritative = true;
          if (reResolved.botId !== undefined)
            botId = reResolved.botId;
          target = await resolveQuietly(controller, dispatcher);
        }
      } catch {}
    }
    if (target === undefined || target.error !== undefined || target.agent === undefined) {
      log(`${sessionId} went quiet, but the dispatching Session ${dispatcher} is gone, so there is nowhere to send the receipt.`);
      await closeReceiptOfTurn(sessionId, endTime, { status: "abandoned", abandonedReason: "dispatcher-gone", closedAt: now() });
      return "closed";
    }
    if (!authoritative && dispatching.botKnown) {
      let ghostId;
      let alreadyDelivered = false;
      try {
        const entries = await readOutbox(outboxPath);
        const mine = entries.filter((entry) => entry.sessionId === sessionId && kindOf(entry) === "receipt" && entry.status === "pending");
        const newest = mine.reduce((best, entry) => best === undefined || entry.endTime > best.endTime || entry.endTime === best.endTime && entry.createdAt > best.createdAt ? entry : best, undefined);
        if (newest !== undefined) {
          ghostId = newest.receiptId;
          alreadyDelivered = newest.deliveredTo === dispatcher && typeof newest.ghostDeliveredAt === "number";
        }
      } catch (error) {
        log(`the receipt outbox could not be read before deciding whether to re-send the receipt for ${sessionId} (${reasonOf(error)}).`);
      }
      if (alreadyDelivered)
        return "pending";
      try {
        await controller.prompt({
          requestId: receiptIdOf(sessionId, endTime),
          sessionId: dispatcher,
          mode: "queue",
          content: [{ type: "text", text: receiptText(record, sessionId, endTime, mark, turn, receiptReason, conclusion, endingKind) }]
        }, AbortSignal.timeout(NOTIFY_TIMEOUT_MS));
      } catch (error) {
        log(`the receipt for ${sessionId} did not go through (${reasonOf(error)}); the next turn to end will try again.`);
        return "pending";
      }
      log(`the receipt for ${sessionId} went to ${dispatcher}, which is not ${botLabelOf(botId, dispatching.botName)}'s current Session; the debt stays pending (delivered-to-ghost).`);
      if (ghostId !== undefined) {
        try {
          await mutateOutbox(outboxPath, (entries) => entries.map((entry) => entry.receiptId === ghostId && entry.status === "pending" ? {
            ...entry,
            deliveredTo: dispatcher,
            ghostDeliveredAt: now(),
            ...botId === undefined ? {} : { dispatcherRef: botId }
          } : entry), now());
        } catch (error) {
          log(`the receipt outbox could not record the ghost delivery for ${sessionId} (${reasonOf(error)}).`);
        }
      }
      return "pending";
    }
    try {
      await controller.prompt({
        requestId: receiptIdOf(sessionId, endTime),
        sessionId: dispatcher,
        mode: "queue",
        content: [{ type: "text", text: receiptText(record, sessionId, endTime, mark, turn, receiptReason, conclusion, endingKind) }]
      }, AbortSignal.timeout(NOTIFY_TIMEOUT_MS));
    } catch (error) {
      log(`the receipt for ${sessionId} did not go through (${reasonOf(error)}); the next turn to end will try again.`);
      return "pending";
    }
    if (!isEnding) {
      notified.add(sessionId);
      try {
        await markNotified(ledgerPath, sessionId, now());
      } catch (error) {
        log(`the receipt for ${sessionId} was delivered, but the ledger could not record notifiedAt (${reasonOf(error)}).`);
      }
    }
    if (dispatcher !== record.dispatcherSessionId) {
      log(`the receipt for ${sessionId} was re-addressed from ${record.dispatcherSessionId} to ${dispatcher} (${botLabelOf(botId, dispatching.botName)} rotated its Session).`);
    }
    log(`receipt for ${sessionId} delivered to the dispatching Session ${dispatcher}.`);
    await closeReceiptOfTurn(sessionId, endTime, {
      status: "delivered",
      closedAt: now(),
      deliveredAt: endTime,
      deliveredTo: dispatcher,
      ...botId === undefined ? {} : { dispatcherRef: botId }
    });
    if (isEnding)
      endingSent.add(receiptId);
    return "delivered";
  }
  async function capture(sessionId, turn, reason, endTime) {
    if (outboxOff)
      return;
    const record = await recordOf(sessionId);
    if (record === undefined)
      return;
    const dispatcher = record.dispatcherSessionId;
    if (dispatcher === undefined || dispatcher === "" || dispatcher === sessionId)
      return;
    const controller = deps.controllerOf?.();
    let terminalKey = endTime;
    if (typeof controller?.resolveAgent === "function" && typeof controller?.events === "function") {
      const resolved = await resolveQuietly(controller, sessionId);
      const reply = await lastAssistantReply(controller, sessionId, resolved?.agent?.session?.seq);
      if ("error" in reply) {
        log(`${sessionId} finished, but ${reply.error}; the receipt is recorded as pending with a textless note.`);
      } else if (reply.text === "") {
        log(`${sessionId} finished, but its last reply is empty; the receipt is recorded as pending with a textless note.`);
      } else {
        terminalKey = reply.seq;
      }
    } else {
      log(`${sessionId} finished, but this host cannot read a session's reply; the receipt is recorded as pending with a textless note.`);
    }
    const entry = {
      receiptId: receiptIdOf(sessionId, terminalKey),
      sessionId,
      headSeq: terminalKey,
      dispatcherSessionId: dispatcher,
      ...record.dispatcherRef === undefined ? {} : { dispatcherRef: record.dispatcherRef },
      ...record.returnTo === undefined ? {} : { returnTo: record.returnTo },
      ...turn === undefined ? {} : { turn },
      ...reason === undefined ? {} : { reason },
      endTime,
      status: "pending",
      attempts: 0,
      createdAt: endTime
    };
    try {
      await mutateOutbox(outboxPath, (entries) => {
        const kept = closeEntry(entries, sessionId, { status: "abandoned", abandonedReason: "superseded", closedAt: endTime }, { keep: entry.receiptId });
        return enqueueEntry(kept.filter((item) => !(item.receiptId === entry.receiptId && item.status !== "pending")), entry);
      }, now());
    } catch (error) {
      log(`the receipt for ${sessionId} could not be written to the receipt outbox (${reasonOf(error)}); it will only be delivered while this host keeps running.`);
    }
  }
  async function captureEnding(sessionId, turn, reason, endTime) {
    if (outboxOff)
      return false;
    const record = await recordOf(sessionId);
    if (record === undefined) {
      log(`${sessionId} ended abnormally, but this plugin keeps no dispatch record for it; no end-of-turn receipt.`);
      return false;
    }
    const dispatcher = record.dispatcherSessionId;
    if (dispatcher === undefined || dispatcher === "" || dispatcher === sessionId) {
      log(`${sessionId} ended abnormally, but its ledger line has no dispatcher; no end-of-turn receipt.`);
      return false;
    }
    const ending = clipEndingKind(typeof reason === "string" ? reason : "");
    const entry = {
      receiptId: receiptIdOf(sessionId, endTime),
      sessionId,
      headSeq: endTime,
      dispatcherSessionId: dispatcher,
      ...record.dispatcherRef === undefined ? {} : { dispatcherRef: record.dispatcherRef },
      ...record.returnTo === undefined ? {} : { returnTo: record.returnTo },
      mark: "",
      ...turn === undefined ? {} : { turn },
      ...reason === undefined ? {} : { reason },
      ending,
      endTime,
      status: "pending",
      attempts: 0,
      createdAt: endTime
    };
    try {
      await mutateOutbox(outboxPath, (entries) => {
        const kept = closeEntry(entries, sessionId, { status: "abandoned", abandonedReason: "superseded", closedAt: endTime }, { keep: entry.receiptId });
        return enqueueEntry(kept, entry);
      }, now());
      return true;
    } catch (error) {
      log(`the end-of-turn receipt for ${sessionId} could not be written to the receipt outbox (${reasonOf(error)}); it will only be delivered while this host keeps running.`);
      return false;
    }
  }
  async function reconcileOnce() {
    const report = { pending: 0, delivered: 0, closed: 0, abandoned: 0 };
    let entries;
    let owed;
    try {
      entries = await readOutbox(outboxPath);
      owed = pendingOf(entries);
    } catch (error) {
      log(`the receipt outbox could not be read, so no deferred receipt was retried (${reasonOf(error)}).`);
      return report;
    }
    if (owed.length === 0) {
      attemptLedger.clear();
      await armFromOutbox(entries);
      return report;
    }
    const owing = new Set(owed.map((entry) => entry.receiptId));
    for (const receiptId of [...attemptLedger.keys()]) {
      if (!owing.has(receiptId))
        attemptLedger.delete(receiptId);
    }
    const receipts = owed.filter((entry) => kindOf(entry) === "receipt");
    const newest = new Map;
    for (const entry of receipts) {
      const current = newest.get(entry.sessionId);
      if (current === undefined || entry.endTime > current.endTime || entry.endTime === current.endTime && entry.createdAt > current.createdAt) {
        newest.set(entry.sessionId, entry);
      }
    }
    for (const [sessionId, entry] of newest) {
      try {
        await mutateOutbox(outboxPath, (entries2) => entries2.map((item) => item.sessionId === sessionId && item.status === "pending" && kindOf(item) === "receipt" && item.receiptId !== entry.receiptId ? { ...item, status: "abandoned", abandonedReason: "superseded", closedAt: now() } : item), now());
      } catch (error) {
        log(`the receipt outbox could not be pruned while retrying the receipt for ${sessionId} (${reasonOf(error)}).`);
      }
      const attempts = attemptsOf(entry);
      if (attempts >= maxAttempts) {
        log(`the receipt for ${sessionId} was retried ${attempts} times without going through; giving up (max-attempts).`);
        await closeOutbox(sessionId, { status: "abandoned", abandonedReason: "max-attempts", closedAt: now() }, { only: entry.receiptId });
        report.abandoned += 1;
        continue;
      }
      const outcome = await deliver(sessionId, entry.endTime, entry.turn, entry.reason, entry.ending);
      if (outcome === "delivered")
        report.delivered += 1;
      else if (outcome === "closed")
        report.closed += 1;
      else {
        report.pending += 1;
        const attemptAt = now();
        const next = attemptsOf(entry) + 1;
        attemptLedger.set(entry.receiptId, next);
        try {
          await mutateOutbox(outboxPath, (entries2) => entries2.map((item) => item.receiptId === entry.receiptId && item.status === "pending" ? { ...item, attempts: Math.max(item.attempts, next), lastAttemptAt: attemptAt } : item), attemptAt);
          attemptLedger.delete(entry.receiptId);
        } catch (error) {
          log(`the receipt outbox could not record retry ${next} for ${sessionId} (${reasonOf(error)}); the attempt count is kept in memory.`);
        }
      }
    }
    await armFromOutbox();
    return report;
  }
  function serialize(task) {
    const next = lane.then(task, task);
    lane = next.then(() => {
      return;
    }, () => {
      return;
    });
    return next;
  }
  function reconcile() {
    return serialize(reconcileOnce);
  }
  async function handle(session, event) {
    const sessionId = typeof session?.id === "string" ? session.id : undefined;
    if (sessionId === undefined || sessionId === "")
      return;
    const type = event?.type;
    if (type !== "turn/start" && type !== "turn/end")
      return;
    const record = await recordOf(sessionId);
    if (record === undefined)
      return;
    if (type === "turn/start") {
      const previous2 = pending.get(sessionId);
      if (previous2 !== undefined) {
        clearTimer(previous2.handle);
        pending.delete(sessionId);
      }
      notified.delete(sessionId);
      await serialize(async () => {
        try {
          await mutateOutbox(outboxPath, (entries) => entries.map((item) => item.sessionId === sessionId && item.status === "pending" && kindOf(item) === "receipt" ? { ...item, status: "abandoned", abandonedReason: "superseded", closedAt: now() } : item), now());
        } catch (error) {
          log(`the pending receipts for ${sessionId} could not be superseded on turn/start (${reasonOf(error)}).`);
        }
      });
      return;
    }
    const reason = typeof event?.data?.reason?.kind === "string" ? event.data.reason.kind : undefined;
    const turn = typeof event?.data?.turn === "number" ? event.data.turn : undefined;
    if (reason !== COMPLETED_REASON) {
      const previous2 = pending.get(sessionId);
      if (previous2 !== undefined)
        clearTimer(previous2.handle);
      pending.delete(sessionId);
      notified.delete(sessionId);
      const endTime2 = now();
      const ending = clipEndingKind(reason ?? "");
      log(`${sessionId} ended turn ${turn === undefined ? "?" : turn} with reason ${shortOf(reason)}; it is an abnormal end (${ending}), handled as an end-of-turn receipt.`);
      const written = await captureEnding(sessionId, turn, reason, endTime2);
      await serialize(async () => {
        const outcome = await deliver(sessionId, endTime2, turn, reason, ending, written);
        if (outcome === "pending")
          await armFromOutbox();
      });
      return;
    }
    const previous = pending.get(sessionId);
    if (previous !== undefined)
      clearTimer(previous.handle);
    const endTime = now();
    const handle2 = setTimer(() => {
      pending.delete(sessionId);
      return serialize(async () => {
        const outcome = await deliver(sessionId, endTime, turn, reason);
        if (outcome === "pending")
          await armFromOutbox();
      });
    }, quietMs);
    pending.set(sessionId, { endTime, handle: handle2 });
    capture(sessionId, turn, reason, endTime);
  }
  return {
    async onEvent(session, event) {
      try {
        await handle(session, event);
      } catch (error) {
        log(`a session event could not be handled (${reasonOf(error)}).`);
      }
    },
    reconcile,
    stop() {
      for (const quiet of pending.values())
        clearTimer(quiet.handle);
      pending.clear();
      disarmRetry();
    },
    pending: () => [...pending.entries()].map(([sessionId, quiet]) => ({ sessionId, endTime: quiet.endTime }))
  };
}
function installDispatchNotify(ctx, opts = {}) {
  const on = ctx?.on;
  if (typeof on !== "function") {
    console.warn("[dsh-worksession-create] this harness context has no `on`, so a Session that finishes cannot report back by itself; read_session_transcript still works.");
    return;
  }
  const notifier = createDispatchNotifier({
    ...opts,
    controllerOf: () => resolveServices(ctx).sessionController,
    subagentsOf: () => resolveServices(ctx).subagents,
    agentsOf: () => resolveServices(ctx).agents,
    identityOf: () => ctx.get?.(WORKSESSION_IDENTITY_SERVICE)
  });
  on.call(ctx, "session/event", (session, event) => {
    notifier.onEvent(session, event);
  });
  notifier.reconcile();
  return notifier;
}

// src/autoresume.ts
var AUTORESUME_ENV_FLAG = "DSH_AUTORESUME_DISABLE";
var AUTORESUME_STATE_DIR_ENV = "DSH_AUTORESUME_STATE_DIR";
var AUTORESUME_PENDING_NAME = "restart-pending.json";
var AUTORESUME_ACK_NAME = "restart-pending.ack.json";
function resolveAutoresumeStateDir(env = process.env, home = homedir3()) {
  const explicit = (env[AUTORESUME_STATE_DIR_ENV] ?? "").trim();
  return explicit !== "" ? explicit : worksessionCreateDir(env, home);
}
var AUTORESUME_STATE_DIR = resolveAutoresumeStateDir();
var AUTORESUME_PENDING_FILE = join4(AUTORESUME_STATE_DIR, AUTORESUME_PENDING_NAME);
var AUTORESUME_ACK_FILE = join4(AUTORESUME_STATE_DIR, AUTORESUME_ACK_NAME);
var AUTORESUME_RETRY_DELAYS_MS = [6000, 12000, 20000];
var AUTORESUME_DELAY_MS = AUTORESUME_RETRY_DELAYS_MS[0];
var AUTORESUME_TIMEOUT_MS = 1e4;
function reasonOf2(error) {
  return error instanceof Error ? error.message : String(error);
}
async function writeAtomicDefault(path, text) {
  const dir = dirname4(path);
  await mkdir3(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile3(tmp, text, "utf8");
  await rename3(tmp, path);
}
function isStrictlyNewer(candidate, acked) {
  const fresh = Date.parse(candidate);
  const old = Date.parse(acked);
  if (!Number.isNaN(fresh) && !Number.isNaN(old))
    return fresh > old;
  return candidate > acked;
}
function wakeupText(pointer, pendingFile) {
  const raw = pointer?.host_pid;
  const pid = typeof raw === "number" || typeof raw === "string" ? String(raw) : "未知";
  return `[重启自检] 宿主已重启（上一个宿主 pid ${pid}）。盘上有接手指针：${pendingFile} —— 先读它再动手，不要凭记忆。`;
}
async function recordFailure(input) {
  const record = {
    result: "send-failed",
    attempts: input.attempts,
    reason: input.reason,
    attempted_at: new Date(input.now()).toISOString()
  };
  if (input.sessionId !== undefined && input.sessionId !== "")
    record.session_id = input.sessionId;
  try {
    await input.writeAtomic(input.ackFile, `${JSON.stringify(record, null, 2)}
`);
    return;
  } catch (error) {
    const ackError = reasonOf2(error);
    input.log(`startup self-check: the failure record could not be written to ${input.ackFile} (${ackError}); the next start will still try again.`);
    return ackError;
  }
}
async function readAckedWrittenAt(ackFile, readText, log) {
  let text;
  try {
    text = await readText(ackFile);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      log(`startup self-check: ${ackFile} could not be read (${reasonOf2(error)}), so this pointer is treated as not yet confirmed.`);
    }
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    log(`startup self-check: ${ackFile} is not valid JSON (${reasonOf2(error)}), so this pointer is treated as not yet confirmed.`);
    return;
  }
  const writtenAt = parsed?.written_at;
  if (typeof writtenAt !== "string" || writtenAt === "") {
    log(`startup self-check: ${ackFile} has no written_at (a failure record, or an old format), so this pointer is treated as not yet confirmed.`);
    return;
  }
  return writtenAt;
}
async function runAutoResume(deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line) => console.warn(`[dsh-worksession-create] ${line}`));
  const attempts = Number.isFinite(deps.attempt) && deps.attempt >= 1 ? Math.trunc(deps.attempt) : 1;
  if (env[AUTORESUME_ENV_FLAG] === "1") {
    const reason = `${AUTORESUME_ENV_FLAG}=1`;
    log(`startup self-check skipped (${reason}); no pointer was read.`);
    return { status: "disabled", reason };
  }
  const stateDir = resolveAutoresumeStateDir(env);
  const pendingFile = deps.pendingFile ?? join4(stateDir, AUTORESUME_PENDING_NAME);
  const ackFile = deps.ackFile ?? join4(stateDir, AUTORESUME_ACK_NAME);
  const readText = deps.readText ?? ((path) => readFile3(path, "utf8"));
  const writeAtomic = deps.writeAtomic ?? writeAtomicDefault;
  const now = deps.now ?? (() => Date.now());
  let pointer;
  try {
    const text2 = await readText(pendingFile);
    const parsed = JSON.parse(text2);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      const reason = `${pendingFile} is not a JSON object`;
      log(`startup self-check: ${reason}; nothing was sent.`);
      return { status: "no-pointer", reason };
    }
    pointer = parsed;
  } catch (error) {
    const reason = reasonOf2(error);
    log(`startup self-check: no usable pointer at ${pendingFile} (${reason}); nothing was sent.`);
    return { status: "no-pointer", reason };
  }
  const writtenAt = pointer.written_at;
  if (typeof writtenAt !== "string" || writtenAt === "") {
    const reason = `${pendingFile} has no written_at`;
    log(`startup self-check: ${reason}, so it cannot be compared with the ack; nothing was sent.`);
    return { status: "written-at-missing", reason };
  }
  const acked = await readAckedWrittenAt(ackFile, readText, log);
  if (acked !== undefined && !isStrictlyNewer(writtenAt, acked)) {
    log(`startup self-check: the pointer written at ${writtenAt} was already confirmed (ack ${acked}); nothing was sent.`);
    return { status: "already-acked", writtenAt };
  }
  const notify = pointer.notify_session_id;
  const sessionId = typeof notify === "string" ? notify.trim() : "";
  if (sessionId === "") {
    const reason = `${pendingFile} has no usable notify_session_id (found ${typeof notify})`;
    log(`startup self-check: ${reason}; nothing was sent.`);
    return { status: "no-target", reason };
  }
  const fail = async (reason) => {
    log(`startup self-check: attempt ${attempts} did not wake Session "${sessionId}" (${reason}); the pointer stays unconfirmed.`);
    const ackError2 = await recordFailure({ ackFile, writeAtomic, log, reason, attempts, sessionId, now });
    return { status: "send-failed", writtenAt, sessionId, reason, attempts, ...ackError2 === undefined ? {} : { ackError: ackError2 } };
  };
  const controller = deps.controllerOf?.();
  const text = wakeupText(pointer, pendingFile);
  if (typeof controller?.prompt !== "function") {
    return await fail("this harness has no sessionController.prompt");
  }
  try {
    const outcome = await controller.prompt({
      requestId: randomUUID2(),
      sessionId,
      mode: "queue",
      content: [{ type: "text", text }]
    }, deps.signal ?? AbortSignal.timeout(AUTORESUME_TIMEOUT_MS));
    if (outcome === false) {
      return await fail(`the harness refused the message for Session "${sessionId}"`);
    }
  } catch (error) {
    return await fail(reasonOf2(error));
  }
  const deliveredAt = now();
  const ack = {
    written_at: writtenAt,
    host_pid: typeof pointer.host_pid === "number" || typeof pointer.host_pid === "string" ? pointer.host_pid : null,
    host_start: pointer.host_start ?? null,
    session_id: sessionId,
    result: "delivered",
    attempts,
    delivered_at: new Date(deliveredAt).toISOString(),
    pending_file: pendingFile,
    message: text
  };
  let ackError;
  try {
    await writeAtomic(ackFile, `${JSON.stringify(ack, null, 2)}
`);
  } catch (error) {
    ackError = reasonOf2(error);
    log(`startup self-check: delivered to ${sessionId}, but the ack could not be written to ${ackFile} (${ackError}); the next start will deliver once more.`);
  }
  log(`startup self-check: the pointer written at ${writtenAt} woke Session ${sessionId} (attempt ${attempts}).`);
  return { status: "delivered", writtenAt, sessionId, attempts, ...ackError === undefined ? {} : { ackError } };
}
function defaultSchedule(fn, ms) {
  const handle = setTimeout(() => {
    fn();
  }, ms);
  handle.unref?.();
  return handle;
}
function installAutoResume(ctx, opts = {}) {
  const log = opts.log ?? ((line) => console.warn(`[dsh-worksession-create] ${line}`));
  const env = opts.env ?? process.env;
  if (env[AUTORESUME_ENV_FLAG] === "1") {
    log(`startup self-check is off (${AUTORESUME_ENV_FLAG}=1); no pointer will be read.`);
    return;
  }
  const schedule = opts.schedule ?? defaultSchedule;
  const configured = opts.retryDelaysMs ?? AUTORESUME_RETRY_DELAYS_MS;
  const delays = configured.filter((ms) => Number.isFinite(ms) && ms >= 0);
  if (delays.length === 0)
    delays.push(AUTORESUME_DELAY_MS);
  if (opts.delayMs !== undefined)
    delays[0] = opts.delayMs;
  const baseDeps = {
    pendingFile: opts.pendingFile,
    ackFile: opts.ackFile,
    env,
    log,
    readText: opts.readText,
    writeAtomic: opts.writeAtomic,
    signal: opts.signal,
    now: opts.now,
    controllerOf: opts.controllerOf ?? (() => resolveServices(ctx).sessionController)
  };
  const attempt = (index) => {
    if (index >= delays.length) {
      log(`startup self-check gave up after ${delays.length} attempt(s); the pointer stays unconfirmed, so the next host start will try again.`);
      return;
    }
    try {
      schedule(() => {
        return runAutoResume({ ...baseDeps, attempt: index + 1 }).then((outcome) => {
          if (outcome.status === "send-failed")
            attempt(index + 1);
          return outcome;
        }).catch((error) => {
          log(`startup self-check crashed (${reasonOf2(error)}); the host is unaffected.`);
          attempt(index + 1);
        });
      }, delays[index]);
    } catch (error) {
      log(`startup self-check could not be scheduled (${reasonOf2(error)}); nothing will be sent.`);
    }
  };
  attempt(0);
}

// src/guards.ts
var SHELL_TOOLS = new Set(["ops_bash", "pwsh", "bash"]);
var TERMINAL_TOOLS = new Set(["terminal_open", "terminal_send"]);
var MIN_FOREGROUND_SLEEP_SECONDS = 20;
var READ_THROTTLE_WINDOW_MS = 10 * 60 * 1000;
var SCHEDULE_GUARD_WINDOW_MS = 10 * 60 * 1000;
var THROTTLE_NOTICE_KIND = "IN_FLIGHT_READ_THROTTLED";
var SCHEDULE_GUARD_KIND = "IN_FLIGHT_SCHEDULE_TIMER";
var NON_WORK_BACKGROUND_KIND = "NON_WORK_BACKGROUND_TASK";
var NON_WORK_TERMINAL_KIND = "NON_WORK_TERMINAL";
var NON_WORK_FOREGROUND_SLEEP_KIND = "NON_WORK_FOREGROUND_SLEEP";
var NON_WORK_JOB_STOP_TIMEOUT_MS = 5000;
var SLEEP_UNIT_SECONDS = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };
function parseGnuSleepToken(token) {
  const m = /^([0-9]*\.?[0-9]+)([smhd]?)$/i.exec(token.trim());
  if (m === null)
    return;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value < 0)
    return;
  const unit = SLEEP_UNIT_SECONDS[(m[2] ?? "").toLowerCase()];
  if (unit === undefined)
    return;
  return value * unit;
}
function parseStartSleepArgs(args) {
  const ms = /(?:-milliseconds|-ms|-m)\s+([0-9]*\.?[0-9]+)/i.exec(args);
  if (ms !== null) {
    const value = Number(ms[1]);
    return Number.isFinite(value) ? value / 1000 : undefined;
  }
  const sec = /(?:-seconds|-s)\s+([0-9]*\.?[0-9]+)/i.exec(args);
  if (sec !== null) {
    const value = Number(sec[1]);
    return Number.isFinite(value) ? value : undefined;
  }
  const positional = /^\s*([0-9]*\.?[0-9]+)/.exec(args);
  if (positional !== null) {
    const value = Number(positional[1]);
    return Number.isFinite(value) ? value : undefined;
  }
  return;
}
function scanLongSleeps(command, thresholdSeconds = MIN_FOREGROUND_SLEEP_SECONDS) {
  const hits = [];
  if (typeof command !== "string" || command.trim() === "")
    return hits;
  for (const match of command.matchAll(/\bstart-sleep\b([^\n;&|]*)/gi)) {
    const seconds = parseStartSleepArgs(match[1] ?? "");
    if (seconds !== undefined && seconds >= thresholdSeconds) {
      hits.push({ seconds, kind: "start-sleep", snippet: (match[0] ?? "").trim() });
    }
  }
  for (const match of command.matchAll(/(?<![\w-])sleep\b([^\n;&|]*)/gi)) {
    const args = match[1] ?? "";
    for (const token of args.split(/\s+/)) {
      const seconds = parseGnuSleepToken(token);
      if (seconds === undefined)
        continue;
      if (seconds >= thresholdSeconds) {
        hits.push({ seconds, kind: "sleep", snippet: `sleep ${token}`.trim() });
        break;
      }
    }
  }
  return hits;
}
function findLongSleep(command, thresholdSeconds = MIN_FOREGROUND_SLEEP_SECONDS) {
  return scanLongSleeps(command, thresholdSeconds)[0];
}

class ReadThrottle {
  windowMs;
  now;
  last = new Map;
  constructor(windowMs = READ_THROTTLE_WINDOW_MS, now = Date.now) {
    this.windowMs = windowMs;
    this.now = now;
  }
  check(key) {
    const at = this.now();
    const previous = this.last.get(key);
    if (previous !== undefined && at - previous < this.windowMs)
      return { allow: false, lastAt: previous };
    this.last.set(key, at);
    return { allow: true };
  }
  peek(key) {
    return this.last.get(key);
  }
  reset() {
    this.last.clear();
  }
}
function parseDtstart(rrule) {
  const m = /DTSTART[^:\n]*:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)/i.exec(rrule);
  if (m === null)
    return;
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  const base = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(base))
    return;
  return m[7].toUpperCase() === "Z" ? base : base - 8 * 60 * 60 * 1000;
}
function freqOf(rrule) {
  const m = /FREQ=([A-Z]+)/i.exec(rrule);
  return m === null ? "" : (m[1] ?? "").toUpperCase();
}
function scheduleVerdict(args, now, windowMs = SCHEDULE_GUARD_WINDOW_MS) {
  if (args?.target === "new_once" || args?.target === "new")
    return { deny: false };
  const rrule = typeof args.rrule === "string" ? args.rrule : "";
  if (rrule.trim() === "")
    return { deny: false };
  const freq = freqOf(rrule);
  const highFrequency = freq === "SECONDLY" || freq === "MINUTELY";
  const dtstart = parseDtstart(rrule);
  const soon = dtstart !== undefined && dtstart <= now + windowMs;
  if (!highFrequency && !soon)
    return { deny: false };
  const why = highFrequency ? `是一条高频规则（FREQ=${freq}），几分钟内就会再触发` : "下一次触发在 10 分钟内";
  return {
    deny: true,
    reason: `工具调用被拦下：本会话还有在途派单，而这条 this_session 定时器${why}，等于用定时器轮询回执；` + "回执会在派出的会话跑完时自动到达，可以改为：结束本轮等回执（没有在途派单时，用户明确要的定时任务照常可建）。"
  };
}
var isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function controllerOf(ctx) {
  try {
    if (ctx.sessionController !== undefined && ctx.sessionController !== null)
      return ctx.sessionController;
  } catch {}
  try {
    return ctx.get?.("sessionController");
  } catch {
    return;
  }
}
async function targetRunning(ctx, sessionId) {
  const controller = controllerOf(ctx);
  if (typeof controller?.resolveAgent !== "function")
    return false;
  try {
    const resolved = await controller.resolveAgent(sessionId);
    return isRecord(resolved) && !("error" in resolved) && isRecord(resolved.agent) && resolved.agent.status === "running";
  } catch {
    return false;
  }
}
function subagentsOf(ctx) {
  try {
    const direct = ctx?.[SUBAGENTS_SERVICE];
    if (direct !== undefined && direct !== null)
      return direct;
  } catch {}
  try {
    const viaGet = ctx?.get?.(SUBAGENTS_SERVICE);
    if (viaGet !== undefined && viaGet !== null)
      return viaGet;
  } catch {}
  return;
}
async function subagentRootOf(ctx, agent) {
  const service = subagentsOf(ctx);
  if (typeof service?.rootOf !== "function")
    return;
  try {
    return await Promise.resolve(service.rootOf(agent));
  } catch {
    return;
  }
}
function sessionIdOf(value) {
  if (typeof value === "string") {
    const id = value.trim();
    return id === "" ? undefined : id;
  }
  if (!isRecord(value))
    return;
  for (const candidate of [value.id, isRecord(value.session) ? value.session.id : undefined]) {
    if (typeof candidate === "string" && candidate.trim() !== "")
      return candidate.trim();
  }
  return;
}
function sessionHeaderOf(agent) {
  if (!isRecord(agent))
    return;
  try {
    const session = isRecord(agent.session) ? agent.session : undefined;
    const header = session?.header ?? agent.header;
    return isRecord(header) ? header : undefined;
  } catch {
    return;
  }
}
function subagentParentOf(agent) {
  const header = sessionHeaderOf(agent);
  if (header === undefined || header.origin !== "subagent")
    return;
  const parent = header.parentSession;
  if (typeof parent === "string" && parent.trim() !== "")
    return parent.trim();
  return;
}
function liveAgentOf(ctx, sessionId) {
  try {
    const direct = ctx?.agents;
    const get = direct?.get;
    if (typeof get === "function")
      return get.call(direct, sessionId);
  } catch {}
  try {
    const service = ctx?.get?.("agents");
    const get = service?.get;
    if (typeof get === "function")
      return get.call(service, sessionId);
  } catch {}
  return;
}
async function parentAgentOf(ctx, parentSessionId) {
  const live = liveAgentOf(ctx, parentSessionId);
  if (live !== undefined && live !== null)
    return live;
  const controller = controllerOf(ctx);
  if (typeof controller?.resolveAgent !== "function")
    return;
  try {
    const resolved = await controller.resolveAgent(parentSessionId);
    if (isRecord(resolved) && !("error" in resolved) && isRecord(resolved.agent))
      return resolved.agent;
  } catch {}
  return;
}
async function workSessionViewOf(ctx, exec, opts = {}) {
  const callerSessionId = dispatcherSessionOf(exec);
  if (callerSessionId === undefined)
    return { isWorkSession: false, via: "none" };
  let records;
  try {
    records = await readLedger(opts.ledgerPath ?? defaultLedgerPath());
  } catch {
    return { isWorkSession: false, callerSessionId, via: "none" };
  }
  const targets = new Set;
  for (const record of records) {
    if (typeof record?.sessionId === "string" && record.sessionId !== "")
      targets.add(record.sessionId);
  }
  if (targets.size === 0)
    return { isWorkSession: false, callerSessionId, via: "none" };
  if (targets.has(callerSessionId)) {
    return { isWorkSession: true, callerSessionId, workSessionId: callerSessionId, via: "caller" };
  }
  const callerAgent = isRecord(exec) ? exec.agent : undefined;
  const rootId = sessionIdOf(await subagentRootOf(ctx, callerAgent));
  if (rootId !== undefined && rootId !== callerSessionId && targets.has(rootId)) {
    return { isWorkSession: true, callerSessionId, workSessionId: rootId, via: "subagent-root" };
  }
  const seen = new Set([callerSessionId]);
  let parentId = subagentParentOf(callerAgent);
  for (let depth = 0;depth < 32 && parentId !== undefined && !seen.has(parentId); depth += 1) {
    if (targets.has(parentId)) {
      return { isWorkSession: true, callerSessionId, workSessionId: parentId, via: "session-parent" };
    }
    seen.add(parentId);
    parentId = subagentParentOf(await parentAgentOf(ctx, parentId));
  }
  return { isWorkSession: false, callerSessionId, via: "none" };
}
async function runningInFlightDispatches(ctx, callerSessionId, opts) {
  let records;
  try {
    records = await readLedger(opts.ledgerPath ?? defaultLedgerPath());
  } catch {
    return [];
  }
  const out = [];
  for (const record of records) {
    if (record.dispatcherSessionId !== callerSessionId)
      continue;
    if (typeof record.notifiedAt === "number")
      continue;
    if (await targetRunning(ctx, record.sessionId))
      out.push(record);
  }
  return out;
}
function nonWorkBackgroundRefusal() {
  return "工具调用被拦下：当前会话不是工作对话，不能开后台任务（run_in_background）；" + "可以改为：把这条命令放到前台、在本回合内跑完直接看结果；" + "确有需要后台跑的长任务，交给工作对话启动，再用 job_output({wait:true}) 取输出。命令没有执行。";
}
function nonWorkTerminalRefusal(toolName) {
  const what = toolName === "terminal_open" ? "打开后台终端（terminal_open）" : "向终端会话写入（terminal_send）";
  return `工具调用被拦下：当前会话不是工作对话，不能${what}；` + "可以改为：在当前回合内直接用前台命令完成这一步；需要保留终端会话的长任务，交给工作对话来开。本次调用没有执行。";
}
function nonWorkSleepRefusal(hit, thresholdSeconds) {
  const seconds = Number.isInteger(hit.seconds) ? String(hit.seconds) : hit.seconds.toFixed(1);
  return `工具调用被拦下：当前会话不是工作对话，而这条命令会在前台等待 ${seconds} 秒（≥${thresholdSeconds} 秒），只会空占当前这一轮；` + "可以改为：① 缩短等待，或拆成几步分别执行；" + "② 本机长任务交给工作对话，用 run_in_background 启动后再用 job_output({wait:true}) 收口。命令没有执行。";
}
function nonWorkPromotedRefusal() {
  return "工具调用被拦下：当前会话不是工作对话，前台命令超时后不能转成后台任务（promoted）；" + "该后台任务已终止，并按前台超时处理。可以改为：缩短等待，或把长任务交给工作对话用 run_in_background 启动后再用 job_output({wait:true}) 取输出。本次调用没有留下后台任务。";
}
function jobsOf(ctx) {
  try {
    const direct = ctx?.jobs;
    if (direct !== undefined && direct !== null)
      return direct;
  } catch {}
  try {
    return ctx.get?.("jobs");
  } catch {
    return;
  }
}
async function stopNonWorkJob(ctx, jobId, owner) {
  const jobs = jobsOf(ctx);
  if (jobs === undefined)
    return;
  try {
    jobs.kill?.(jobId, owner, "non-work session cannot keep a background job");
  } catch {}
  try {
    await jobs.wait?.(jobId, NON_WORK_JOB_STOP_TIMEOUT_MS, owner);
  } catch {}
  try {
    jobs.remove?.(jobId, owner);
  } catch {}
}
function readThrottleNotice(target) {
  return `工具调用被拦下：目标会话 ${target} 仍在运行、这一单还没收到终态回执，且 10 分钟内已经读过一次；` + "回执会在它跑完时自动到达，可以改为：结束本轮等回执；确实还要再读时，用 read_session_transcript 并带上 full: true——full 只绕过在途限流，不改变返回条数或截断；要更多内容请用更大的 last（1..200）。";
}
function listThrottleNotice() {
  return "工具调用被拦下：本会话还有在途派单、还没收到终态回执，且 10 分钟内已经列过一次；" + "回执会自动到达，可以改为：结束本轮等回执；确实还要再列时，用 list_dispatched_sessions 并带上 full: true——full 只绕过在途限流，不改变返回内容；要看更多请调大 limit（1..20），或用 all: true 列全量。";
}
function installToolGuards(ctx, deps = {}) {
  const on = ctx.on;
  if (typeof on !== "function")
    return;
  const now = deps.now ?? (() => Date.now());
  const threshold = deps.sleepThresholdSeconds ?? MIN_FOREGROUND_SLEEP_SECONDS;
  const throttle = deps.throttle ?? new ReadThrottle(deps.readWindowMs ?? READ_THROTTLE_WINDOW_MS, now);
  const ledgerOpts = { ledgerPath: deps.ledgerPath };
  const workViews = new WeakMap;
  const GUARDED_TOOLS = new Set([
    ...SHELL_TOOLS,
    ...TERMINAL_TOOLS,
    "schedule_create",
    "read_session_transcript",
    "list_dispatched_sessions"
  ]);
  on.call(ctx, "tools/pre-execute", async (exec, next) => {
    try {
      const toolName = typeof exec?.name === "string" ? exec.name : "";
      if (!GUARDED_TOOLS.has(toolName))
        return next();
      const caller = dispatcherSessionOf(exec);
      if (caller === undefined)
        return next();
      if (TERMINAL_TOOLS.has(toolName)) {
        const view = await workSessionViewOf(ctx, exec, ledgerOpts);
        if (view.isWorkSession)
          return next();
        const denial = {
          kind: "deny",
          reason: nonWorkTerminalRefusal(toolName),
          info: { name: NON_WORK_TERMINAL_KIND, code: NON_WORK_TERMINAL_KIND, tool: toolName }
        };
        return denial;
      }
      if (SHELL_TOOLS.has(toolName)) {
        const args = isRecord(exec.arguments) ? exec.arguments : {};
        const view = await workSessionViewOf(ctx, exec, ledgerOpts);
        if (isRecord(exec))
          workViews.set(exec, view.isWorkSession);
        if (args.run_in_background === true) {
          if (view.isWorkSession)
            return next();
          const denial2 = {
            kind: "deny",
            reason: nonWorkBackgroundRefusal(),
            info: { name: NON_WORK_BACKGROUND_KIND, code: NON_WORK_BACKGROUND_KIND }
          };
          return denial2;
        }
        if (typeof args.script_path === "string" && args.script_path.trim() !== "")
          return next();
        if (typeof args.command !== "string")
          return next();
        const hit = findLongSleep(args.command, threshold);
        if (hit === undefined)
          return next();
        if (view.isWorkSession)
          return next();
        const denial = {
          kind: "deny",
          reason: nonWorkSleepRefusal(hit, threshold),
          info: { name: NON_WORK_FOREGROUND_SLEEP_KIND, code: NON_WORK_FOREGROUND_SLEEP_KIND, seconds: hit.seconds }
        };
        return denial;
      }
      if (toolName === "schedule_create") {
        const running = await runningInFlightDispatches(ctx, caller, ledgerOpts);
        if (running.length === 0)
          return next();
        const verdict = scheduleVerdict(isRecord(exec.arguments) ? exec.arguments : {}, now(), deps.scheduleWindowMs ?? SCHEDULE_GUARD_WINDOW_MS);
        if (!verdict.deny)
          return next();
        const denial = {
          kind: "deny",
          reason: verdict.reason,
          info: { name: SCHEDULE_GUARD_KIND, code: SCHEDULE_GUARD_KIND }
        };
        return denial;
      }
      if (toolName === "read_session_transcript") {
        const args = isRecord(exec.arguments) ? exec.arguments : {};
        if (args.full === true)
          return next();
        const target = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
        if (target === "")
          return next();
        let record;
        try {
          record = (await readLedger(ledgerOpts.ledgerPath ?? defaultLedgerPath())).find((item) => item.sessionId === target);
        } catch {
          return next();
        }
        if (record === undefined || typeof record.notifiedAt === "number")
          return next();
        if (!await targetRunning(ctx, target))
          return next();
        const decision = throttle.check(`read|${caller}|${target}`);
        if (decision.allow)
          return next();
        const denial = {
          kind: "deny",
          reason: readThrottleNotice(target),
          info: { name: THROTTLE_NOTICE_KIND, code: THROTTLE_NOTICE_KIND, lastReadAt: decision.lastAt }
        };
        return denial;
      }
      if (toolName === "list_dispatched_sessions") {
        const args = isRecord(exec.arguments) ? exec.arguments : {};
        if (args.full === true)
          return next();
        const running = await runningInFlightDispatches(ctx, caller, ledgerOpts);
        if (running.length === 0)
          return next();
        const decision = throttle.check(`list|${caller}`);
        if (decision.allow)
          return next();
        const denial = {
          kind: "deny",
          reason: listThrottleNotice(),
          info: { name: THROTTLE_NOTICE_KIND, code: THROTTLE_NOTICE_KIND, lastReadAt: decision.lastAt }
        };
        return denial;
      }
      return next();
    } catch {
      return next();
    }
  });
  const onPost = ctx.on;
  if (typeof onPost !== "function")
    return;
  onPost.call(ctx, "tools/post-execute", async (exec, result, next) => {
    let denial;
    try {
      const toolName = typeof exec?.name === "string" ? exec.name : "";
      if (!SHELL_TOOLS.has(toolName))
        return next();
      if (!isRecord(result) || result.isError === true)
        return next();
      const value = isRecord(result.value) ? result.value : undefined;
      const kind = value === undefined || typeof value.kind !== "string" ? "" : value.kind;
      if (kind !== "promoted" && kind !== "background")
        return next();
      const caller = dispatcherSessionOf(exec);
      if (caller === undefined)
        return next();
      const cached = isRecord(exec) ? workViews.get(exec) : undefined;
      const isWorkSession = cached ?? (await workSessionViewOf(ctx, exec, ledgerOpts)).isWorkSession;
      if (isWorkSession)
        return next();
      const agentId = exec.agent?.id;
      const owner = typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : caller;
      const rawJobId = value === undefined ? undefined : value.jobId;
      const jobId = typeof rawJobId === "string" && rawJobId.trim() !== "" ? rawJobId.trim() : undefined;
      if (jobId !== undefined)
        await stopNonWorkJob(ctx, jobId, owner);
      denial = {
        kind: "block",
        feedback: [{ type: "text", text: kind === "background" ? nonWorkBackgroundRefusal() : nonWorkPromotedRefusal() }],
        info: {
          name: NON_WORK_BACKGROUND_KIND,
          code: NON_WORK_BACKGROUND_KIND,
          tool: toolName,
          resultKind: kind,
          ...jobId === undefined ? {} : { jobId }
        }
      };
    } catch {
      return next();
    }
    return denial ?? next();
  });
}

// src/panel.ts
import { mkdirSync as mkdirSync2, readFileSync as readFileSync2, renameSync, unlinkSync, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { dirname as dirname5, join as join5 } from "node:path";
var PANEL_ROUTE = "/worksession-create/launch-options";
var FALLBACK_PRESET_IDS = ["standard", "cordis", "chat", "ptc", "minimal"];
var FALLBACK_PERMISSION = "danger-full-access";
var UNGROUPED_LABEL = "未分组";
var EDITABLE_FIELDS = [
  "model",
  "effort",
  "permission",
  "preset",
  "team_mode",
  "allowVariableWorkspace",
  "workspace",
  "folder",
  "workDir",
  "turnTimeoutMinutes"
];
var BODY_LIMIT_BYTES = 64 * 1024;
function serviceOf(host, name) {
  try {
    const get = host.get;
    return typeof get === "function" ? get.call(host, name) : undefined;
  } catch {
    return;
  }
}
function hostSourceOf(host) {
  return {
    agentDefaultModel: serviceOf(host, "agentDefaultModel"),
    permissionPresets: serviceOf(host, "permissionPresets"),
    agentTeams: serviceOf(host, "agentTeams")
  };
}
function hostDefaultsOf(host) {
  const state = {};
  try {
    const registry = serviceOf(host, "agentPresets");
    const value = registry?.defaultId;
    if (typeof value === "string" && value.trim() !== "")
      state.preset = value.trim();
  } catch {}
  try {
    const registry = serviceOf(host, "permissionPresets");
    const direct = registry?.defaultPreset;
    let value = typeof direct === "string" && direct.trim() !== "" ? direct.trim() : undefined;
    if (value === undefined && typeof registry?.catalog === "function") {
      const catalog = asPlainObject(registry.catalog());
      if (typeof catalog?.defaultPreset === "string" && catalog.defaultPreset.trim() !== "")
        value = catalog.defaultPreset.trim();
    }
    if (value !== undefined)
      state.permission = value;
  } catch {}
  try {
    const teams = serviceOf(host, "agentTeams");
    if (typeof teams?.defaultEnabled === "boolean")
      state.teamMode = teams.defaultEnabled;
  } catch {}
  return state;
}
function launchOptionsPath(env, home) {
  const override = env[LAUNCH_OPTIONS_ENV]?.trim();
  if (override)
    return override;
  return join5(worksessionCreateDir(env, home), LAUNCH_OPTIONS_FILE);
}
function asPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}
function toPresetOption(raw) {
  const record = raw;
  if (typeof record?.id !== "string" || record.id.trim() === "")
    return;
  const option = { id: record.id.trim() };
  if (typeof record.name === "string" && record.name.trim() !== "")
    option.name = record.name;
  if (typeof record.description === "string" && record.description.trim() !== "")
    option.description = record.description;
  if (typeof record.broken === "boolean")
    option.broken = record.broken;
  return option;
}
async function listPresets(host) {
  try {
    const registry = serviceOf(host, "agentPresets");
    const listed = typeof registry?.list === "function" ? await registry.list() : undefined;
    if (Array.isArray(listed)) {
      const presets = listed.map(toPresetOption).filter((option) => option !== undefined);
      if (presets.length > 0)
        return { presets, source: "host" };
    }
  } catch {}
  return { presets: FALLBACK_PRESET_IDS.map((id) => ({ id })), source: "fallback" };
}
function presetOptionsOf(presets) {
  return presets.map((preset) => {
    const option = { value: preset.id, label: preset.name ?? preset.id };
    if (preset.description !== undefined)
      option.note = preset.description;
    else if (preset.broken === true)
      option.note = "（宿主标记该档已损坏）";
    return option;
  });
}
function permissionCandidates(host) {
  try {
    const registry = serviceOf(host, "permissionPresets");
    const names = registry?.names;
    if (Array.isArray(names)) {
      const values = names.filter((name) => typeof name === "string" && name.trim() !== "").map((name) => name.trim());
      if (values.length > 0) {
        return { options: values.map((value) => ({ value, label: value })), source: "host" };
      }
    }
  } catch {}
  return { options: [{ value: FALLBACK_PERMISSION, label: FALLBACK_PERMISSION }], source: "fallback" };
}
function workspaceOptionOf(raw) {
  const record = asPlainObject(raw);
  if (record === undefined)
    return;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (id === "")
    return;
  const title = typeof record.title === "string" && record.title.trim() !== "" ? record.title.trim() : undefined;
  const path = typeof record.path === "string" && record.path.trim() !== "" ? record.path.trim() : undefined;
  const option = { value: id, label: title ?? path ?? id };
  if (path !== undefined && path !== option.label)
    option.note = path;
  return option;
}
function workspaceCandidates(host) {
  const ungrouped = { value: "", label: UNGROUPED_LABEL, note: "会话不加入任何工作区，位置取文件夹那一列" };
  try {
    const registry = serviceOf(host, "workspaceRegistry");
    const listed = typeof registry?.list === "function" ? registry.list() : undefined;
    if (Array.isArray(listed)) {
      const options = listed.map(workspaceOptionOf).filter((option) => option !== undefined).filter((option) => option.value !== "");
      if (options.length > 0)
        return { options: [ungrouped, ...options], source: "host" };
    }
  } catch {}
  return { options: [ungrouped], source: "fallback" };
}
function effortOptionsOf(model) {
  const reasoning = asPlainObject(model.reasoning);
  if (reasoning === undefined || !Array.isArray(reasoning.efforts))
    return [];
  const options = [];
  for (const raw of reasoning.efforts) {
    const effort = asPlainObject(raw);
    if (effort === undefined || typeof effort.id !== "string" || effort.id.trim() === "")
      continue;
    const id = effort.id.trim();
    const label = typeof effort.name === "string" && effort.name.trim() !== "" ? effort.name.trim() : id;
    const option = { value: id, label };
    if (typeof effort.description === "string" && effort.description.trim() !== "")
      option.note = effort.description.trim();
    options.push(option);
  }
  return options;
}
async function modelCandidates(host) {
  const empty = { models: [], efforts: {}, failures: [], defaultModel: "", defaultEffort: "", source: "fallback" };
  try {
    const controller = serviceOf(host, "modelController");
    if (typeof controller?.catalog !== "function")
      return empty;
    const catalog = await controller.catalog();
    const record = asPlainObject(catalog);
    if (record === undefined)
      return empty;
    const models = [];
    const efforts = {};
    if (Array.isArray(record.groups)) {
      for (const rawGroup of record.groups) {
        const group = asPlainObject(rawGroup);
        if (group === undefined || typeof group.id !== "string" || group.id.trim() === "")
          continue;
        if (!Array.isArray(group.models))
          continue;
        const groupName = typeof group.name === "string" && group.name.trim() !== "" ? group.name.trim() : undefined;
        for (const rawModel of group.models) {
          const model = asPlainObject(rawModel);
          if (model === undefined || typeof model.id !== "string" || model.id.trim() === "")
            continue;
          const value = `${group.id.trim()}/${model.id.trim()}`;
          const label = typeof model.name === "string" && model.name.trim() !== "" ? model.name.trim() : model.id.trim();
          const option = { value, label };
          if (groupName !== undefined)
            option.note = groupName;
          models.push(option);
          efforts[value] = effortOptionsOf(model);
        }
      }
    }
    if (models.length === 0)
      return empty;
    const failures = [];
    if (Array.isArray(record.failures)) {
      for (const rawFailure of record.failures) {
        const failure = asPlainObject(rawFailure);
        if (failure === undefined)
          continue;
        failures.push({
          provider: typeof failure.provider === "string" ? failure.provider : "",
          message: typeof failure.message === "string" ? failure.message : String(failure.message ?? "")
        });
      }
    }
    const selection = asPlainObject(record.default);
    const defaultModel = selection !== undefined && typeof selection.provider === "string" && selection.provider.trim() !== "" && typeof selection.model === "string" && selection.model.trim() !== "" ? `${selection.provider.trim()}/${selection.model.trim()}` : "";
    const defaultEffort = selection !== undefined && typeof selection.reasoningEffort === "string" ? selection.reasoningEffort : "";
    return { models, efforts, failures, defaultModel, defaultEffort, source: "host" };
  } catch {
    return empty;
  }
}
function presetFieldOptions(presets) {
  const specials = [
    {
      value: PRESET_DEFAULT_MARK,
      label: "auto（配置初值：不预设固定档）",
      note: "配置文件的内置初值：派单默认不传 preset、跟随这里；配置为 auto 时 options.preset 为空、守门不介入，取宿主当前默认档，读不到兜底 standard。除显式 default 直接落 standard 外，显式传其他非空档名都会压过配置并成为守门输入，但先按宿主档名校验（不认或损坏整单失败，不会被守门兜底）：显式 auto 按普通档名查表（通常被拒）；通过校验且非 standard/default 的档名在 agy 目标上同样会被守门改成 standard。配置为 auto 且工具未显式传具体档名时，若目标会是 agy provider 且宿主默认档非 standard，须显式传 standard 或先把这里改成具体档名。"
    },
    {
      value: PRESET_HOST_MARK,
      label: "不跟随宿主默认（default）",
      note: "不读宿主默认档，直接按 standard 落座（与显式写 standard 等价，仅在回执里记成 default）。"
    }
  ];
  const taken = new Set(specials.map((option) => option.value));
  return [...specials, ...presets.filter((option) => !taken.has(option.value))];
}
function buildFields(current, template, candidates, modelState, hostDefaults) {
  const effortOptions = candidates.efforts[current.model] ?? [];
  const defaultModel = modelState.defaultModel !== "" ? modelState.defaultModel : template.model;
  const defaultEffort = modelState.defaultEffort !== "" ? modelState.defaultEffort : template.effort;
  return [
    {
      name: "model",
      kind: candidates.models.length > 0 ? "select" : "text",
      editable: true,
      value: current.model,
      ...candidates.models.length > 0 ? { options: candidates.models } : {},
      hint: defaultModel === "" ? "空＝跟随宿主全局默认" : `宿主当前默认：${defaultModel}`
    },
    {
      name: "effort",
      kind: effortOptions.length > 0 ? "select" : "text",
      editable: true,
      value: current.effort,
      ...effortOptions.length > 0 ? { options: effortOptions } : {},
      hint: defaultEffort === "" ? "空＝跟随派活会话；模型未钉时不生效" : `宿主当前默认：${defaultEffort}`
    },
    {
      name: "permission",
      kind: "select",
      editable: true,
      value: current.permission,
      options: candidates.permissions,
      hint: hostDefaults.permission === undefined ? "未读到宿主当前默认权限档" : `宿主当前默认：${hostDefaults.permission}`
    },
    {
      name: "preset",
      kind: "select",
      editable: true,
      value: current.preset,
      options: presetFieldOptions(candidates.presets),
      hint: hostDefaults.preset === undefined ? "未读到宿主当前默认档（auto 时兜底 standard）" : `宿主当前默认：${hostDefaults.preset}`
    },
    {
      name: "team_mode",
      kind: "boolean",
      editable: true,
      value: current.team_mode,
      hint: hostDefaults.teamMode === undefined ? "未读到宿主当前默认" : `宿主当前默认：${hostDefaults.teamMode ? "开" : "关"}`
    },
    {
      name: "allowVariableWorkspace",
      kind: "boolean",
      editable: true,
      value: current.allowVariableWorkspace,
      hint: current.allowVariableWorkspace ? "开：允许显式传入 workspace/folder；folder/workDir 落位时必须映射到所属已注册工作区（不建未分组会话）" : "关（默认）：禁止显式传入 workspace/folder，只使用本页默认落点"
    },
    {
      name: "workspace",
      kind: "select",
      editable: true,
      value: current.workspace,
      options: candidates.workspaces,
      hint: current.workspace === "" ? "未指定工作区：位置取下面的 folder/workDir（落位时仍须映射到所属已注册工作区）" : `工作区 id：${current.workspace}（会话真正挂入该工作区，出现在项目列表里）`
    },
    {
      name: "folder",
      kind: "text",
      editable: true,
      value: current.folder,
      hint: current.workspace === "" ? "workspace/workDir 为空时用这个目录；落位时映射到包含它的已注册工作区（须是已存在目录）" : "workspace 非空时本字段不生效"
    },
    {
      name: "workDir",
      kind: "text",
      editable: true,
      value: current.workDir,
      hint: current.workDir === "" ? "工作会话落点目录：填一个已存在的目录，没显式给位置的工作会话优先落到这里（落位时映射到所属已注册工作区）" : `工作会话落点目录：${current.workDir}（落位时映射到所属已注册工作区）`
    },
    {
      name: "turnTimeoutMinutes",
      kind: "number",
      editable: true,
      value: current.turnTimeoutMinutes,
      hint: `默认 ${DEFAULT_TURN_TIMEOUT_MINUTES} 分钟。仅对 Bot 自己的当前会话生效（工作会话、子代理、普通用户会话不提醒）：同一轮连续运行超过阈值只提醒一次，下一轮重新计时；只向正在跑的这一轮 steer 插一句提醒，不自动停、不取消、不改权限、不打断工具调用；提醒文案只讲收尾策略：判断或几步内能收尾的直接做完，做不完写 handoff 交给工作会话。填 0 或留空＝关闭；改动从下一轮开始生效。`
    },
    {
      name: "title",
      kind: "text",
      editable: false,
      value: "",
      reason: "由每单显式给定（工具 schema 里 title 是 required），不写进 launch-options.json"
    }
  ];
}
async function readSnapshot(host, extra = {}) {
  const env = process.env;
  const home = homedir4();
  const defaults = hostSourceOf(host);
  const current = loadLaunchConfig({ env, home, host: defaults });
  const template = hostInitialConfig(defaults);
  const presetState = await listPresets(host);
  const permissionState = permissionCandidates(host);
  const workspaceState = workspaceCandidates(host);
  const modelState = await modelCandidates(host);
  const hostDefaults = hostDefaultsOf(host);
  const candidates = {
    presets: presetOptionsOf(presetState.presets),
    permissions: permissionState.options,
    workspaces: workspaceState.options,
    models: modelState.models,
    efforts: modelState.efforts
  };
  const sources = {
    model: modelState.source,
    effort: modelState.source,
    permission: permissionState.source,
    preset: presetState.source,
    team_mode: "host",
    allowVariableWorkspace: "host",
    workspace: workspaceState.source,
    folder: "host",
    workDir: "host",
    turnTimeoutMinutes: "host"
  };
  const snapshot = {
    current,
    template,
    fields: buildFields(current, template, candidates, modelState, hostDefaults),
    candidates,
    sources,
    failures: modelState.failures
  };
  if (extra.reordered === true)
    snapshot.reordered = true;
  return snapshot;
}
function sendJson(res, status, body) {
  const text = `${JSON.stringify(body, null, 2)}
`;
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(text);
}
function statusOf(error) {
  if (error instanceof SessionCreateError) {
    if (error.code === "config-invalid" || error.code === "preset-invalid")
      return 400;
    return 500;
  }
  return 500;
}
function reasonOf3(error) {
  return error instanceof Error ? error.message : String(error);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled)
        return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk) => {
      if (settled)
        return;
      const text = typeof chunk === "string" ? chunk : String(chunk ?? "");
      size += Buffer.byteLength(text, "utf8");
      if (size > BODY_LIMIT_BYTES) {
        fail(new SessionCreateError("body-too-large", `请求体超过 ${BODY_LIMIT_BYTES} 字节上限`));
        return;
      }
      chunks.push(text);
    });
    req.on("end", () => {
      if (settled)
        return;
      settled = true;
      resolve(chunks.join(""));
    });
    req.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
  });
}
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function rewriteFields(text, patch) {
  const lines = text.split(/\r?\n/);
  const next = [...lines];
  let rewroteAll = true;
  for (const key of Object.keys(patch)) {
    const pattern = new RegExp(`^(\\s*"${escapeRegExp(key)}"\\s*:\\s*)(.*?)(,?)\\s*$`);
    const hits = [];
    for (let index2 = 0;index2 < next.length; index2 += 1) {
      const line2 = next[index2];
      if (line2.trimStart().startsWith("//"))
        continue;
      if (pattern.test(line2))
        hits.push(index2);
    }
    if (hits.length !== 1) {
      rewroteAll = false;
      break;
    }
    const index = hits[0];
    const line = next[index];
    next[index] = line.replace(pattern, (_match, head, _old, comma) => `${head}${JSON.stringify(patch[key])}${comma}`);
  }
  if (rewroteAll)
    return { text: next.join(`
`), reordered: false };
  const stripped = lines.filter((line) => !line.trimStart().startsWith("//")).join(`
`);
  const parsed = asPlainObject(JSON.parse(stripped));
  if (parsed === undefined)
    throw new SessionCreateError("config-invalid", "launch-options.json: 顶层必须是对象");
  for (const key of Object.keys(patch))
    parsed[key] = patch[key];
  return { text: `${JSON.stringify(parsed, null, 2)}
`, reordered: true };
}
function writeAtomic(path, text) {
  mkdirSync2(dirname5(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync2(tmp, text, "utf8");
  try {
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}
async function readPatch(host, body) {
  const unknownKeys = Object.keys(body).filter((key) => !EDITABLE_FIELDS.includes(key));
  if (unknownKeys.length > 0) {
    throw new SessionCreateError("config-invalid", `未知字段：${unknownKeys.join(", ")}；只接受 ${EDITABLE_FIELDS.join(", ")}`);
  }
  const patch = {};
  for (const field of EDITABLE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field))
      continue;
    const value = body[field];
    if (field === "team_mode" || field === "allowVariableWorkspace") {
      if (typeof value !== "boolean")
        throw new SessionCreateError("config-invalid", `launch-options.json: ${field} 必须是布尔值`);
      patch[field] = value;
      continue;
    }
    if (field === "turnTimeoutMinutes") {
      if (typeof value === "number") {
        patch[field] = value;
        continue;
      }
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed === "") {
          patch[field] = "";
          continue;
        }
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) {
          throw new SessionCreateError("config-invalid", "launch-options.json: turnTimeoutMinutes 必须是非负有限数或留空（0 或留空＝关闭）");
        }
        patch[field] = parsed;
        continue;
      }
      throw new SessionCreateError("config-invalid", "launch-options.json: turnTimeoutMinutes 必须是非负有限数或留空（0 或留空＝关闭）");
    }
    if (typeof value !== "string") {
      throw new SessionCreateError("config-invalid", `launch-options.json: ${field} 必须是字符串`);
    }
    patch[field] = value.trim();
  }
  const { presets } = await listPresets(host);
  if (typeof patch.preset === "string") {
    const allowed = new Set([PRESET_DEFAULT_MARK, PRESET_HOST_MARK, ...presets.map((option) => option.id)]);
    if (!allowed.has(patch.preset)) {
      throw new SessionCreateError("config-invalid", `未知的 preset：${JSON.stringify(patch.preset)}；可用值：${[...allowed].join(", ")}`);
    }
  }
  if (typeof patch.workspace === "string" && patch.workspace !== "") {
    const { options } = workspaceCandidates(host);
    if (!options.some((option) => option.value === patch.workspace)) {
      throw new SessionCreateError("config-invalid", `未知的 workspace：${JSON.stringify(patch.workspace)}`);
    }
  }
  if (typeof patch.folder === "string" && patch.folder !== "") {
    if (!await isFolder(patch.folder)) {
      throw new SessionCreateError("config-invalid", `folder 不是已存在的目录：${patch.folder}`);
    }
  }
  if (typeof patch.workDir === "string" && patch.workDir !== "") {
    if (!await isFolder(patch.workDir)) {
      throw new SessionCreateError("config-invalid", `workDir 不是已存在的目录：${patch.workDir}`);
    }
  }
  return patch;
}
async function writePatch(host, patch) {
  const env = process.env;
  const home = homedir4();
  const defaults = hostSourceOf(host);
  const path = launchOptionsPath(env, home);
  const before = loadLaunchConfig({ env, home, host: defaults });
  const expected = validateLaunchConfig({ ...before, ...patch });
  const next = rewriteFields(readFileSync2(path, "utf8"), patch);
  writeAtomic(path, next.text);
  const after = loadLaunchConfig({ env, home, host: defaults });
  if (JSON.stringify(after) !== JSON.stringify(expected)) {
    throw new SessionCreateError("write-verify-failed", "写入后回读的配置与预期不一致；文件已原子替换，请检查 launch-options.json");
  }
  return readSnapshot(host, { reordered: next.reordered });
}
async function handleRead(host, res) {
  sendJson(res, 200, await readSnapshot(host));
}
async function handleWrite(host, req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (error) {
    if (error instanceof SessionCreateError && error.code === "body-too-large") {
      sendJson(res, 413, { error: error.message });
      return;
    }
    sendJson(res, 400, { error: `读取请求体失败: ${reasonOf3(error)}` });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    sendJson(res, 400, { error: `请求体不是合法 JSON: ${reasonOf3(error)}` });
    return;
  }
  const body = asPlainObject(parsed);
  if (body === undefined) {
    sendJson(res, 400, { error: "请求体必须是 JSON 对象" });
    return;
  }
  try {
    const patch = await readPatch(host, body);
    sendJson(res, 200, await writePatch(host, patch));
  } catch (error) {
    sendJson(res, statusOf(error), { error: reasonOf3(error) });
  }
}
function installPanel(ctx) {
  const host = ctx ?? {};
  const inject = host.inject;
  if (typeof inject !== "function")
    return;
  try {
    inject.call(host, ["webServer"], (inner) => {
      const webServer = inner?.webServer;
      if (webServer === undefined || typeof webServer.register !== "function")
        return;
      try {
        webServer.register?.({
          kind: "exact",
          path: PANEL_ROUTE,
          auth: "anonymous",
          handler: async (req, res) => {
            try {
              const method = (req.method ?? "GET").toUpperCase();
              if (method === "GET") {
                await handleRead(host, res);
                return;
              }
              if (method === "POST") {
                await handleWrite(host, req, res);
                return;
              }
              res.setHeader("allow", "GET, POST");
              sendJson(res, 405, { error: `不支持的方法 ${method}` });
            } catch (error) {
              sendJson(res, statusOf(error), { error: reasonOf3(error) });
            }
          }
        });
      } catch {}
    });
  } catch {}
}

// src/turn-reminder.ts
import { randomUUID as randomUUID3 } from "node:crypto";
import { homedir as homedir5 } from "node:os";
var TURN_REMINDER_PROMPT_TIMEOUT_MS = 1e4;
var TURN_REMINDER_EFFECT_LABEL = "dsh-worksession-create: turn timeout reminder";
function reasonOf4(error) {
  return error instanceof Error ? error.message : String(error);
}
function unrefHandle(handle) {
  try {
    handle?.unref?.();
  } catch {}
}
function scheduleUnrefTimer(fn, ms) {
  const handle = setTimeout(() => {
    fn();
  }, ms);
  unrefHandle(handle);
  return handle;
}
function cancelScheduledTimer(handle) {
  clearTimeout(handle);
}
function turnTimeoutReminderText(minutes) {
  return "[单轮运行超时提醒] 本轮已连续运行超过 " + minutes + " 分钟。" + "先看当前在做什么：如果只是判断、汇报，或几步内能安全收尾，就直接做完并给出结果。" + "如果是执行、探查、调试、长时间测试这类会越做越大的工作，就不要再开新的排查、测试或长命令；能做完就做完，做不完就如实说没做完、在本轮停下收尾。" + "停下时写一份简短 handoff（已完成到哪、证据与文件路径、卡在哪、下一步动作和约束），交给工作会话继续：已有对应工作会话用 session_message 续投，没有就用 create_session 新建；交完结束本轮。" + "这只是提醒：不会自动停止或取消本轮，也不打断正在进行的工具调用。";
}
function createTurnReminder(deps = {}) {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? scheduleUnrefTimer;
  const clearTimer = deps.clearTimer ?? cancelScheduledTimer;
  const log = deps.log ?? ((line) => console.warn("[dsh-worksession-create] " + line));
  const configOf = deps.configOf ?? (() => loadLaunchConfig({ env: deps.env, home: deps.home }));
  const identityOf = deps.identityOf ?? (() => {
    return;
  });
  const controllerOf2 = deps.controllerOf ?? (() => {
    return;
  });
  const active = new Map;
  let disposed = false;
  function isCurrentBotSession(sessionId, state) {
    if (disposed || state.cancelled || active.get(sessionId) !== state)
      return false;
    try {
      const identity = identityOf();
      return typeof identity?.isCurrentBotSession === "function" && identity.isCurrentBotSession(sessionId) === true;
    } catch {
      return false;
    }
  }
  async function isWorkLedgerTarget(sessionId) {
    const path = deps.ledgerPath ?? defaultLedgerPath(deps.env ?? process.env, deps.home ?? homedir5());
    const records = await readLedger(path);
    return records.some((record) => record.sessionId === sessionId);
  }
  function drop(sessionId, state) {
    state.cancelled = true;
    if (state.timer !== undefined) {
      clearTimer(state.timer);
      state.timer = undefined;
    }
    if (active.get(sessionId) === state)
      active.delete(sessionId);
  }
  function cancel(sessionId) {
    const state = active.get(sessionId);
    if (state === undefined)
      return;
    drop(sessionId, state);
    state.abort?.abort();
  }
  async function fire(sessionId, state) {
    if (disposed || state.cancelled || state.fired || active.get(sessionId) !== state)
      return;
    state.fired = true;
    state.timer = undefined;
    try {
      if (!isCurrentBotSession(sessionId, state))
        return;
      if (await isWorkLedgerTarget(sessionId))
        return;
      if (disposed || state.cancelled || active.get(sessionId) !== state)
        return;
      const controller = controllerOf2();
      if (controller === undefined || typeof controller.prompt !== "function") {
        log("turn timeout reminder for " + sessionId + " was not sent: this harness has no sessionController.prompt.");
        return;
      }
      let status;
      try {
        const resolved = typeof controller.resolveAgent === "function" ? await controller.resolveAgent(sessionId) : undefined;
        status = resolved?.agent?.status;
      } catch (error) {
        if (!disposed && !state.cancelled) {
          log("turn timeout reminder for " + sessionId + " was not sent: could not confirm the target is running (" + reasonOf4(error) + ").");
        }
        return;
      }
      if (disposed || state.cancelled || active.get(sessionId) !== state)
        return;
      if (status !== "running") {
        if (!disposed && !state.cancelled) {
          log("turn timeout reminder for " + sessionId + " was skipped: the target is not running (" + (status === undefined ? "status unreported" : String(status)) + ").");
        }
        return;
      }
      const abort = new AbortController;
      state.abort = abort;
      const timeout = AbortSignal.timeout(TURN_REMINDER_PROMPT_TIMEOUT_MS);
      const anySignal = AbortSignal.any;
      const signal = typeof anySignal === "function" ? anySignal.call(AbortSignal, [abort.signal, timeout]) : timeout;
      await controller.prompt({
        requestId: randomUUID3(),
        sessionId,
        mode: "steer",
        content: [{ type: "text", text: turnTimeoutReminderText(state.minutes) }]
      }, signal);
    } catch (error) {
      if (!disposed && !state.cancelled) {
        log("turn timeout reminder for " + sessionId + " could not be delivered (" + reasonOf4(error) + "); it will not be retried in this turn.");
      }
    } finally {
      state.abort = undefined;
    }
  }
  async function handleEvent(session, event) {
    if (disposed)
      return;
    const sessionId = typeof session?.id === "string" ? session.id : "";
    if (sessionId === "")
      return;
    const payload = event;
    const type = payload?.type;
    if (type === "turn/end") {
      cancel(sessionId);
      return;
    }
    if (type !== "turn/start")
      return;
    const turn = typeof payload?.data?.turn === "number" && Number.isFinite(payload.data.turn) ? payload.data.turn : undefined;
    const previous = active.get(sessionId);
    if (previous !== undefined && !previous.cancelled) {
      if (turn !== undefined && previous.turn === turn)
        return;
      drop(sessionId, previous);
      previous.abort?.abort();
    }
    const state = {
      ...turn === undefined ? {} : { turn },
      minutes: 0,
      startedAt: now(),
      dueAt: 0,
      fired: false,
      cancelled: false
    };
    active.set(sessionId, state);
    let minutes;
    try {
      minutes = configOf().turnTimeoutMinutes;
    } catch (error) {
      drop(sessionId, state);
      log("turn timeout reminder could not read launch-options.json (" + reasonOf4(error) + "); no reminder is scheduled for " + sessionId + ".");
      return;
    }
    if (minutes === "" || minutes === 0) {
      drop(sessionId, state);
      return;
    }
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) {
      drop(sessionId, state);
      log("turn timeout reminder ignored an invalid threshold for " + sessionId + "; expected non-negative minutes or blank.");
      return;
    }
    let workTarget = false;
    try {
      workTarget = await isWorkLedgerTarget(sessionId);
    } catch (error) {
      if (!disposed && active.get(sessionId) === state) {
        drop(sessionId, state);
        log("turn timeout reminder skipped for " + sessionId + ": the dispatch ledger could not be read (" + reasonOf4(error) + ").");
      }
      return;
    }
    if (disposed || state.cancelled || active.get(sessionId) !== state)
      return;
    if (workTarget) {
      drop(sessionId, state);
      return;
    }
    if (!isCurrentBotSession(sessionId, state)) {
      drop(sessionId, state);
      return;
    }
    const delayMs = Math.max(1, Math.round(minutes * 60000));
    state.minutes = minutes;
    state.dueAt = state.startedAt + delayMs;
    const remaining = Math.max(0, state.dueAt - now());
    try {
      const handle = setTimer(() => {
        state.timer = undefined;
        return fire(sessionId, state);
      }, remaining);
      if (state.cancelled || disposed || active.get(sessionId) !== state) {
        clearTimer(handle);
        return;
      }
      state.timer = handle;
      if (deps.setTimer !== undefined)
        unrefHandle(handle);
    } catch (error) {
      drop(sessionId, state);
      log("turn timeout reminder could not be scheduled for " + sessionId + " (" + reasonOf4(error) + ").");
    }
  }
  return {
    async onEvent(session, event) {
      try {
        await handleEvent(session, event);
      } catch (error) {
        log("a session event could not be handled by the turn timeout reminder (" + reasonOf4(error) + ").");
      }
    },
    dispose() {
      if (disposed)
        return;
      disposed = true;
      for (const state of active.values()) {
        state.cancelled = true;
        if (state.timer !== undefined) {
          clearTimer(state.timer);
          state.timer = undefined;
        }
        state.abort?.abort();
      }
      active.clear();
    },
    pending() {
      return [...active.entries()].filter(([, state]) => !state.cancelled && state.minutes > 0).map(([sessionId, state]) => ({
        sessionId,
        ...state.turn === undefined ? {} : { turn: state.turn },
        minutes: state.minutes,
        dueAt: state.dueAt,
        fired: state.fired
      }));
    }
  };
}
function installTurnReminder(ctx, opts = {}) {
  const on = ctx?.on;
  if (typeof on !== "function") {
    console.warn("[dsh-worksession-create] this harness context has no on hook, so the turn timeout reminder cannot watch turns; the four tools still work.");
    return;
  }
  const reminder = createTurnReminder({
    ...opts,
    controllerOf: opts.controllerOf ?? (() => resolveServices(ctx).sessionController),
    identityOf: opts.identityOf ?? (() => {
      try {
        return ctx.get?.(WORKSESSION_IDENTITY_SERVICE);
      } catch {
        return;
      }
    })
  });
  let removeListener;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned)
      return;
    cleaned = true;
    reminder.dispose();
    try {
      removeListener?.();
    } catch {}
  };
  const attach = () => {
    const disposer = on.call(ctx, "session/event", (session, event) => {
      reminder.onEvent(session, event);
    });
    if (typeof disposer === "function")
      removeListener = disposer;
  };
  const effect = ctx.effect;
  try {
    if (typeof effect === "function") {
      effect.call(ctx, () => {
        attach();
        return cleanup;
      }, TURN_REMINDER_EFFECT_LABEL);
    } else {
      attach();
    }
  } catch (error) {
    cleanup();
    console.warn("[dsh-worksession-create] the turn timeout reminder could not be attached (" + reasonOf4(error) + "); it is not active.");
    return;
  }
  return {
    onEvent: reminder.onEvent,
    pending: reminder.pending,
    dispose: cleanup
  };
}

// src/preset-prompt.ts
function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}
function toPresetEntries(raw) {
  if (!Array.isArray(raw))
    return [];
  const entries = [];
  for (const item of raw) {
    const record = item;
    const id = nonEmpty(record?.id);
    if (id === undefined)
      continue;
    const entry = { id };
    const pname = nonEmpty(record?.name);
    if (pname !== undefined)
      entry.name = pname;
    const pdesc = nonEmpty(record?.description);
    if (pdesc !== undefined)
      entry.description = pdesc;
    if (record?.broken !== undefined)
      entry.broken = record.broken;
    entries.push(entry);
  }
  return entries;
}
function formatPresetPrompt(entries) {
  const usable = entries.filter((entry) => entry.broken === undefined);
  const broken = entries.filter((entry) => entry.broken !== undefined);
  const lines = [
    "选档（preset）：默认不传 `preset`，跟随 `launch-options.json` 的 `preset` 配置；不得无故手传覆盖（只有用户明确要求改档时才显式传）。默认不传时：配置为通过宿主校验的具体档名（非 `standard`/`default`）且目标模型/派活人解析为 `agy` provider，插件守门会自动改 `standard`，不用手传（配置了无效或损坏的档名仍整单失败，不建会话）；配置为 `auto` 时 `options.preset` 为空、守门不介入，取宿主当前默认档，若宿主默认档非 `standard` 且目标会是 `agy` provider，才显式传 `standard`（或先把配置 `preset` 写成具体档名）。显式传非空档名会压过配置并成为守门输入：`default` 直接落 `standard`；其他档名先按宿主档名校验（不认或损坏整单失败，不会被守门兜底），通过校验且非 `standard` 的有效档名在 `agy` 目标上同样被改成 `standard`；显式 `auto` 按普通档名查表（通常 `preset-unknown`）；空串等同未传。下面是这个宿主此刻可用的 agent 预设，仅供了解："
  ];
  if (usable.length === 0) {
    lines.push("- （宿主此刻没有报告任何可用的档）");
  } else {
    for (const entry of usable) {
      const label = entry.name === undefined ? entry.id : `${entry.id}（${entry.name}）`;
      lines.push(entry.description === undefined ? `- ${label}` : `- ${label}：${entry.description}`);
    }
  }
  if (broken.length > 0) {
    lines.push(`以下档宿主已标记损坏、跑不起来，不要选：${broken.map((entry) => entry.id).join("、")}`);
  }
  lines.push("不传 `preset` ＝ 按 `launch-options.json` 的配置走（配置为 `auto` 时 `options.preset` 为空、守门不介入，取宿主当前默认档，读不到兜底 `standard`；配置为通过校验的非 `standard`/`default` 具体档名且目标 provider 为 `agy` 时守门自动改 `standard`）。");
  return lines.join(`
`);
}
function fallbackPresetPrompt(reason) {
  const head = "选档（preset）：默认不传 `preset`，跟随 `launch-options.json` 的 `preset` 配置；不得无故手传覆盖（只有用户明确要求改档时才显式传）。默认不传时：配置为通过宿主校验的具体档名（非 `standard`/`default`）且目标模型/派活人解析为 `agy` provider，插件守门会自动改 `standard`（配置了无效或损坏的档名仍整单失败，不建会话）；配置为 `auto` 时 `options.preset` 为空、守门不介入，取宿主当前默认档，若宿主默认档非 `standard` 且目标会是 `agy` provider，才显式传 `standard`（或先把配置 `preset` 写成具体档名）。显式传非空档名会压过配置并成为守门输入：`default` 直接落 `standard`；其他档名先按宿主档名校验（不认或损坏整单失败，不会被守门兜底），通过校验且非 `standard` 的有效档名在 `agy` 目标上同样被改成 `standard`；显式 `auto` 按普通档名查表（通常 `preset-unknown`）；空串等同未传。这个宿主此刻没有给出可读的 agent 预设清单。";
  return reason === undefined ? head : `${head}（读取失败：${reason}）`;
}
async function loadPresetPrompt(services) {
  const registry = services.agentPresets;
  if (typeof registry?.list !== "function") {
    return { prompt: fallbackPresetPrompt("宿主没有 agentPresets.list"), source: "fallback" };
  }
  try {
    const raw = await registry.list();
    const entries = toPresetEntries(raw);
    if (entries.length === 0) {
      return { prompt: fallbackPresetPrompt("宿主返回的档清单为空或是认不出的形状"), source: "fallback" };
    }
    return { prompt: formatPresetPrompt(entries), source: "host" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { prompt: fallbackPresetPrompt(reason), source: "fallback" };
  }
}

// src/index.ts
var name = "dsh-worksession-create";
var inject = ["tools"];
var output = {
  schema: { type: "string" },
  render: (_args, value) => [{ type: "text", text: String(value) }]
};
var CREATE_DESCRIPTION_BASE = [
  "Start a new Session in a DSH workspace or an existing working folder you name, and deliver one prompt into it.",
  "Give exactly one of `workspace` (a workspace id, or its exact folder path) or `folder` (an existing folder).",
  "When `launch-options.json` sets `allowVariableWorkspace=false` (default), explicit `workspace`/`folder` is refused and the Session uses only the configured default location; when `true`, explicit locations are allowed but a `folder` is resolved to the registered DSH workspace that contains it (longest path-prefix match, case-insensitive, path-boundary safe) and the Session is attached to that workspace (never ungrouped). If the folder is outside every registered workspace, the call fails.",
  "Configured `folder`/`workDir` defaults follow the same rule whenever used as the Session location: they must map to an owning registered workspace (no ungrouped Session). Configured `workspace` keeps its original meaning (id or exact path).",
  "`preset` is normally omitted: the Session follows `launch-options.json`'s `preset` (do not pass it to override the user's configured preset unless the user explicitly asks). With `preset` omitted: the configured preset is checked against the host first (an unknown or broken name is refused and no Session is made); a valid concrete configured preset other than `standard`/`default` is forced to `standard` by the plugin guard when the target model or dispatcher resolves to the `agy` provider (no need to pass it); when the configured preset is `auto`, `options.preset` stays empty and the guard does not run, so the Session takes the host's current default preset — if that default is not `standard` and the target would be `agy`, pass `standard` explicitly or set a concrete configured preset first. A non-empty explicit `preset` overrides the config and becomes the guard input: `default` lands directly on `standard`; any other name is checked against the host first (an unknown or broken name is refused and no Session is made), and a valid concrete name other than `standard`/`default` is forced to `standard` on an `agy` target; an explicit `auto` is looked up as a preset name (usually `preset-unknown`); an empty string counts as omitted.",
  "When `model` is omitted and `launch-options.json` has no non-empty `model`, the Session follows the host's global default model (selected in the DSH GUI). Pin a specific model only by giving `model` as `provider/model`; if pinning an explicit model fails, the Session still starts and `modelNote` reports the mismatch. A config file may also supply these launch options; see `launch-options.json`.",
  "The session id is written to a dispatch ledger, so its result can be collected later with read_session_transcript.",
  "`permission` is also normally omitted. A non-empty `permission` argument wins; otherwise a non-default `permission` in `launch-options.json` is used. When the argument is omitted and the config keeps the built-in default, the plugin requests `danger-full-access` if the host has `commands.execute`; when the host lacks it, no preset is set and the Session runs at the host default, reported in `permissionNote`. A non-empty `permission` argument (even `danger-full-access`) or a non-default config value fails with `host-missing` when the host lacks `commands.execute`. `read-only`, `workspace-write`, and `auto` have their approval policy pinned to `never` after creation and before the prompt; `auto` still has the host auto-review every tool call and requires the approval service. Other modes leave the approval policy alone. The result and ledger record the requested name; the Session record kept by the host is the authority on what actually took effect.",
  "Receipts for this dispatch go to the dispatching Session by default, or to `return_to` when given. `return_to` accepts an explicit `session-…` id; when the optional DSBot identity row (`dsh-worksession-create/dsbot`) is mounted and readable, it also accepts the Bot's id, name, role, alias, or current Session id. `return_to` also becomes the ledger's `dispatcherSessionId` and the target Session consulted for the effort fallback and the agy-provider check. Both completion receipts and abnormal-ending receipts go to that target.",
  "Use it to open a work line in a project. The Session belongs to the user, not to the calling Session.",
  "When a turn ends normally, the plugin sends that Session's last assistant reply back to the receipt target once the Session is quiet (120 seconds with no new turn, status idle, its own child dispatches (the Sessions it dispatched and any native `subagent` descendants, nested ones included) stopped, and the transcript not already read); no terminal mark is required in the reply. The receipt body is the part of the last assistant reply before its first standalone `[DISPATCH DETAILS]` line (a line whose trimmed text is exactly that marker; the plugin appends this format requirement to every dispatch prompt, so write the conclusion and the next actions before the marker and put process details after it — content after the marker stays in the transcript, readable with read_session_transcript). Without such a line, or when nothing non-empty precedes it, the whole reply is sent verbatim. Either way the body is capped at 12000 chars; if the reply could not be read or was empty, a short mechanical note naming the Session id is sent instead. A turn the host ends abnormally (aborted, interrupted, error, blocked, max-tokens) gets an end-of-turn receipt naming that reason immediately, without waiting for quiet, and ignores the marker. Either way the receipt is written to disk before it is delivered and retried from there, so a restart or a crash no longer loses it. A new turn supersedes any pending receipt from an earlier turn.",
  "After dispatching, end your turn and wait for the receipt instead of polling read_session_transcript or list_dispatched_sessions in the same turn.",
  "A receipt only means the Session stopped, not that the work passed review; read its reply and evidence, resume the same Session with session_message instead of opening a new one, and prefer file paths over pasting long bodies in prompts and receipts."
].join(" ");
function createDescription(presetPrompt) {
  return [CREATE_DESCRIPTION_BASE, presetPrompt].join(`
`);
}
var MESSAGE_DESCRIPTION = [
  "Send one more message into a Session that already exists, by its session id. No new Session is created.",
  "This is how a dispatch that is already running gets corrected or added to, and how an idle Session is resumed in place without replaying its whole history into a new one.",
  'A running Session gets the message spliced into the turn that is in flight (mode "steer"): the host delivers it at once, so the Session reads it on its next step instead of waiting for the turn to end.',
  'An idle Session (its turn has finished) always gets the message queued into the same Session (mode "queue"), whether or not the dispatch ledger still lists it in flight; the receipt mechanism never decides whether this Session may be continued.',
  "The result states the delivery mode actually used and the state the harness reported (running, idle, or unreported); only a running Session is reported as steered.",
  "After sending, end your turn: when the target Session finishes, its terminal receipt arrives by itself, so there is no need to read the transcript just to confirm this message was received.",
  "A session id this harness does not know is refused and nothing is sent; the call reports what it actually did.",
  "Only read the transcript when you need the content or the user explicitly asks for it."
].join(" ");
var READ_DESCRIPTION = [
  "Read back what a Session has said and where it stands, by session id: its latest messages (oldest first) and whether its current turn has already ended.",
  "This is how a dispatched Session's result is collected without opening it by hand: pass the id from create_session or from the dispatch ledger.",
  "`last` sets how many messages to bring back (1..200, default 40); older ones remain readable with a bigger value.",
  "`full: true` only bypasses the in-flight read throttle; it does not change how many messages are returned or the truncation. Use a larger `last` (1..200) when you need more content."
].join(" ");
var LIST_DESCRIPTION = [
  "List the Sessions this plugin dispatched, newest first, with each one's state right now: still working, its last turn finished, or a read error.",
  "By default only the dispatches made by the calling Session are listed; pass `all: true` to see every dispatch in the ledger.",
  "Use it to see which dispatches are ready to collect; read_session_transcript then gives the content.",
  "`full: true` only bypasses the in-flight list throttle; it does not change what the list returns. Use `limit` (1..20) or `all: true` when you need to see more."
].join(" ");
function statusLine(transcript) {
  const how = transcript.statusFrom === "host" ? "the harness reports this Session as" : "";
  if (transcript.statusFrom === "host") {
    return transcript.status === "running" ? `still working (${how} running)` : `finished (${how} idle)`;
  }
  if (transcript.status === "running")
    return `still working (turn ${transcript.turn} has not ended, read from the Session's own events)`;
  if (transcript.status === "idle")
    return `finished (turn ${transcript.turn} ended, read from the Session's own events)`;
  return "the prompt has not started a turn yet";
}
function formatTranscript(transcript) {
  const head = [
    `Session ${transcript.sessionId}${transcript.title === undefined ? "" : ` · "${transcript.title}"`} — ${statusLine(transcript)}`,
    transcript.placement === undefined ? "" : `place: ${transcript.placement}${transcript.dispatchedAt === undefined ? "" : ` · dispatched ${stamp(transcript.dispatchedAt)}`}`,
    `head seq ${transcript.headSeq}${transcript.newEvents === undefined ? "" : ` (${transcript.newEvents} new event(s) since the last read)`}`
  ].filter((line) => line !== "");
  const body = transcript.messages.map((message) => `[${message.role} · ${stamp(message.time)}] ${message.text}`);
  const tail = [];
  if (body.length === 0)
    tail.push("(no user or assistant message in the range that was read)");
  if (transcript.hasMore)
    tail.push("(older events exist; call again with a bigger `last` to see more)");
  if (transcript.ledgerError !== undefined)
    tail.push(`(the dispatch ledger could not be used: ${transcript.ledgerError})`);
  return [...head, ...body.length === 0 ? [] : body, ...tail].join(`
`);
}
function formatMessage(result) {
  const target = `Session ${result.sessionId}${result.title === undefined ? "" : ` · "${result.title}"`}`;
  const place = result.placement === undefined ? "" : `place: ${result.placement}`;
  const head = result.mode === "queue" ? `Queued a message into idle ${target}.` : result.targetState === "running" ? `Steered a message into ${target}.` : `Sent a message into ${target} with mode "steer"; the harness did not report whether this Session is running or idle.`;
  const state = result.mode === "queue" ? 'The harness reports this Session as idle, so the message was queued back into the same Session (mode "queue") for its next turn. The same Session is reused; its history was not replayed.' : result.targetState === "running" ? 'The harness reports this Session as still running, so this goes into the turn that is in flight. The host spliced it into the turn that is running (mode "steer"): the Session reads it on its next step, without waiting for that turn to finish.' : `The harness did not report this Session's state, so whether its turn is still running or already idle is unknown. The message was sent with mode "steer", the path used when a turn is running. The host accepted it, but that does not prove which turn reads it or that it has been read.`;
  const ledger = result.ledgerError === undefined ? "" : `(the dispatch ledger could not be read, so this Session was not matched to a dispatch: ${result.ledgerError})`;
  return [
    head,
    ...place === "" ? [] : [place],
    state,
    "Now end your turn; the terminal receipt will arrive by itself when the Session finishes, and there is no need to read the transcript to confirm delivery.",
    ...ledger === "" ? [] : [ledger]
  ].join(`
`);
}
async function refreshCreateDescription(tool, ctx, state) {
  if (state.enriched)
    return;
  try {
    const { prompt, source } = await loadPresetPrompt(resolveServices(ctx));
    if (source !== "host")
      return;
    tool.description = createDescription(prompt);
    state.enriched = true;
  } catch {}
}
function apply(ctx) {
  installToolGuards(ctx);
  const services = resolveServices(ctx);
  const seen = preflight(services);
  const seenRead = preflightRead(services);
  const seenMessage = preflightMessage(services);
  const seenOptions = preflightOptions(services);
  console.log(seen.length === 0 ? "[dsh-worksession-create] loaded; the host services create_session needs were all present at load." : `[dsh-worksession-create] loaded; at load MISSING: ${seen.join(", ")} (the tool re-checks on every call)`);
  console.log(seenRead.length === 0 ? "[dsh-worksession-create] loaded; the host services the read-back tools need were all present at load." : `[dsh-worksession-create] loaded; at load MISSING for read-back: ${seenRead.join(", ")} (the tools re-check on every call)`);
  console.log(seenMessage.length === 0 ? "[dsh-worksession-create] loaded; the host services session_message needs were all present at load." : `[dsh-worksession-create] loaded; at load MISSING for session_message: ${seenMessage.join(", ")} (the tool re-checks on every call)`);
  console.log(seenOptions.length === 0 ? "[dsh-worksession-create] loaded; the host services the session options need were all present at load." : `[dsh-worksession-create] loaded; at load MISSING for session options: ${seenOptions.join(", ")} (create_session re-checks on every call)`);
  const register = services.tools?.register?.bind(services.tools);
  const presetState = { enriched: false };
  const createTool = defineTool({
    name: "create_session",
    description: createDescription(fallbackPresetPrompt()),
    parameters: {
      title: { type: "string", required: true, description: "Name of the new Session, as it shows in the user's session list." },
      prompt: { type: "string", required: true, description: "The message delivered into the new Session." },
      workspace: { type: "string", description: "A DSH workspace: its id, or its exact folder path. Give this or `folder`, not both. Refused when launch-options.json allowVariableWorkspace=false (default)." },
      folder: { type: "string", description: "An existing folder path. When allowVariableWorkspace=true, it is mapped to the registered DSH workspace that contains it (longest path-prefix match) and the Session is attached to that workspace (never ungrouped); if outside every registered workspace the call fails. Refused when allowVariableWorkspace=false (default). Give this or `workspace`, not both." },
      preset: { type: "string", description: "Agent preset for the new Session, fixed when it is created. Omit it (the default) and `launch-options.json` decides. Do not pass `preset` to override the user's configured preset unless the user explicitly asks. With `preset` omitted: the configured preset is checked against the host first (an unknown or broken name is refused and no Session is made); a valid concrete configured preset other than `standard`/`default` is forced to `standard` by the plugin guard when the target model or dispatcher resolves to the `agy` provider; when the configured preset is `auto`, `options.preset` stays empty and the guard does not run, so the Session takes the host's current default preset (falling back to `standard` when the host reports none) — if that default is not `standard` and the target would be `agy`, pass `standard` explicitly or set a concrete configured preset first. A non-empty explicit `preset` overrides the config and becomes the guard input: `default` lands directly on `standard`; any other name (`standard`, `minimal`, `ptc`, or one this deployment declares) is checked against the host first, is refused with the list of names it has when unknown or broken, and a valid concrete name other than `standard`/`default` is forced to `standard` on an `agy` target; an explicit `auto` is also looked up as a preset name (there is usually no preset named `auto`) — it does not mean the host default; an empty string counts as omitted. `auto` is only the built-in initial value of `launch-options.json`, where it means using the host's current default preset. The result carries `presetNote`: one line stating which preset it landed on and why." },
      requires: { type: "array", items: { type: "string" }, description: "Capabilities this card needs from the preset's declared plugins, checked before any Session is created. Three entry forms: a capability label (files / edit / write / search / bash / subagent / workflow / skill / document / cordis / plugins / web / todo / jobs / schedule / present / ask / plan), a package name (`@scope/pkg`, any declared module of that package counts), or a tool name (`read`, `bash`, `cordis_inspect`, `mcp__context7__query-docs`). Missing one entry fails the whole dispatch: no Session is made. MCP tools are mounted at the profile level, not by any preset, so an `mcp__*` entry always fails." },
      permission: { type: "string", description: "Permission mode for the new Session, set with the host's own `/permission` command before the prompt. Common values are `read-only`, `workspace-write`, `danger-full-access`, and `auto`; names are judged by the host, the plugin applies the value exactly as given and never rewrites it, and an unknown name is refused by the host, which lists the valid ones. Precedence: a non-empty `permission` argument > a non-empty non-default `permission` in `launch-options.json` > built-in default `danger-full-access`. When the argument is omitted and the config keeps the built-in default, the plugin requests `danger-full-access` if the host has `commands.execute`; when the host lacks it, no preset is set and the Session runs at the host default, reported in `permissionNote`. A non-empty `permission` argument (even `danger-full-access`) or a non-default config value fails with `host-missing` and no Session is made when the host lacks `commands.execute`. `read-only`, `workspace-write`, and `auto` have the approval policy pinned to `never` right after creation and before the prompt, so an approval or auto-reviewer denial is final instead of stalling on a prompt nobody answers; `read-only` and `workspace-write` also need the host Session to accept appended events (`session.append`) for that write. `auto` still has the host auto-review every tool call and additionally requires the host approval service; if the host permission list is readable and contains no `auto`, `auto` fails with `host-missing` and no Session is made (if the list is unreadable, the host `/permission` command decides). Other modes leave the approval policy unchanged. If the mode cannot be applied or the policy cannot be pinned, the Session is archived and the dispatch fails. The result and ledger record the requested name; the host Session record is the authority on what actually took effect." },
      model: { type: "string", description: "Model for the new Session, written `provider/model`. Omit it and the Session follows the host's global default model (selected in the DSH GUI), unless `launch-options.json` has a non-empty `model`. A string without one slash, or with an empty side, is refused and no Session is made." },
      effort: { type: "string", description: "Reasoning effort for the new Session. It takes effect only when a model is pinned (a non-empty `model` argument or config `model`); without a pinned model it is ignored. Omit it and, when the model is pinned, the dispatching Session's own effort is passed through, unless `launch-options.json` has a non-empty `effort`." },
      team_mode: { type: "boolean", description: "true = enable the host's agent-team mode for the new Session right after it is created, before the prompt. When omitted, `launch-options.json` decides; `false` unless that config sets `team_mode` true. Fails closed: if the host has no such capability or enabling it fails, the Session is archived and the dispatch fails, with a failed ledger row attempted." },
      return_to: { type: "string", description: "Receipt target for this dispatch. A non-empty value accepts an explicit `session-…` id. When the optional DSBot identity row (`dsh-worksession-create/dsbot`) is mounted and DSBot state is readable, it also accepts the Bot's id, name, role, alias, or current Session id (case-insensitive): a matching Bot with a current Session resolves to that Session; a matching Bot with no current Session falls back to the Bot's id (usually not a valid Session, so receipts may end as abandoned `dispatcher-gone`); an unknown target that is not a `session-…` id fails with `unknown-return-target` and no Session is made. When omitted or blank, receipts go to the dispatching Session. `return_to` also sets the ledger's `dispatcherSessionId` and is the target Session consulted for the effort fallback and the agy-provider check; when the target belongs to a Bot, the ledger also records an opaque `dispatcherRef` and receipts prefer that Bot's current Session. Both completion receipts and abnormal-ending receipts go to this target." }
    },
    output,
    async execute(args, exec) {
      if (!presetState.enriched)
        refreshCreateDescription(createTool, ctx, presetState);
      try {
        const result = await createSessionIn(resolveServices(ctx), args, { dispatcherSessionId: dispatcherSessionOf(exec) });
        const renameNote = result.renamed ? "" : " (the host would not rename it, so it keeps its default title)";
        const ledgerNote = result.ledgerError === undefined ? `Recorded in the dispatch ledger (${result.ledgerPath}); read_session_transcript collects its result later.` : `WARNING: the Session is running, but recording it in the dispatch ledger failed (${result.ledgerError}) — keep this session id by hand.`;
        const options = [
          result.preset === undefined ? "" : `preset ${result.preset}`,
          result.permission === undefined ? "" : `permission ${result.permission}`,
          result.model === undefined ? "" : `model ${result.model}`,
          result.effort === undefined ? "" : `effort ${result.effort}`,
          result.team_mode === true ? "team mode on" : ""
        ].filter((part) => part !== "");
        const returnToNote = result.returnTo === undefined ? "" : `- receipt target: "${result.returnTo}"${result.returnToSessionId ? ` (session ${result.returnToSessionId})` : ""}`;
        const permissionNote = result.permissionNote === undefined ? "" : `NOTE: ${result.permissionNote}`;
        const modelNote = result.modelNote === undefined ? "" : `NOTE: ${result.modelNote}`;
        const presetNote = result.presetNote === undefined ? "" : `- ${result.presetNote}`;
        return [
          `Started a new Session in ${result.placement}.`,
          `- title: ${result.title}${renameNote}`,
          `- session id: ${result.sessionId}`,
          ...options.length === 0 ? [] : [`- options: ${options.join(" · ")} (permission is what was requested; the Session itself is the record)`],
          ...permissionNote === "" ? [] : [permissionNote],
          ...modelNote === "" ? [] : [modelNote],
          ...presetNote === "" ? [] : [presetNote],
          ...returnToNote === "" ? [] : [returnToNote],
          "The prompt is queued in the Session.",
          ledgerNote
        ].join(`
`);
      } catch (error) {
        if (error instanceof SessionCreateError)
          return `Could not start the Session: ${error.message}`;
        const reason = error instanceof Error ? error.message : String(error);
        return `Could not start the Session: ${reason}`;
      }
    }
  });
  register?.(createTool);
  register?.(defineTool({
    name: "read_session_transcript",
    description: READ_DESCRIPTION,
    parameters: {
      sessionId: { type: "string", required: true, description: "The Session to read: the id create_session returned, or one listed by list_dispatched_sessions. It cannot be omitted — a dispatch can never be guessed." },
      last: { type: "number", description: "How many of the newest messages to bring back (1..200; default 40)." },
      full: { type: "boolean", description: "`full: true` only bypasses the in-flight read throttle; it does not change how many messages are returned or the truncation. Use a larger `last` (1..200) when you need more content." }
    },
    output,
    async execute(args) {
      try {
        return formatTranscript(await readSessionIn(resolveServices(ctx), args));
      } catch (error) {
        if (error instanceof SessionCreateError)
          return `Could not read the Session: ${error.message}`;
        const reason = error instanceof Error ? error.message : String(error);
        return `Could not read the Session: ${reason}`;
      }
    }
  }));
  register?.(defineTool({
    name: "list_dispatched_sessions",
    description: LIST_DESCRIPTION,
    parameters: {
      limit: { type: "number", description: "How many of the newest dispatches to show (1..20; default 5)." },
      all: { type: "boolean", description: "List every dispatch in the ledger instead of only the ones made by the calling Session (default false; for auditing)." },
      full: { type: "boolean", description: "`full: true` only bypasses the in-flight list throttle; it does not change what the list returns. Use `limit` (1..20) or `all: true` when you need to see more." }
    },
    output,
    async execute(args, exec) {
      const live = resolveServices(ctx);
      const missing = preflightRead(live);
      let ledger;
      try {
        ledger = await listDispatchedIn(live, args, { exec });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return `Could not read the dispatch ledger: ${reason}`;
      }
      if (ledger.lines.length === 0) {
        const caller = args.all === true ? undefined : dispatcherSessionOf(exec);
        return caller === undefined ? `No Session has been dispatched from this plugin yet (ledger: ${ledger.ledgerPath}).` : `No Session has been dispatched by this Session yet (ledger: ${ledger.ledgerPath}; pass all: true to see every dispatch).`;
      }
      const header = missing.length === 0 ? `Dispatched Sessions, newest first (ledger: ${ledger.ledgerPath})` : `Dispatched Sessions, newest first (ledger: ${ledger.ledgerPath}; this harness cannot read them back — missing ${missing.join(", ")})`;
      const lines = ledger.lines.map((line, index) => {
        const head = `${index + 1}. ${line.record.sessionId} · "${line.record.title}" · ${line.record.placement}`;
        const when = `dispatched ${stamp(line.record.dispatchedAt)}`;
        if (line.error !== undefined)
          return `${head}
   - unreadable: ${line.error} (${when})`;
        const state = line.status === "running" ? "still working" : line.status === "idle" ? "its last turn finished" : "not started";
        const fresh = line.newEvents === undefined ? "" : ` · ${line.newEvents} new event(s) since the last read`;
        return `${head}
   - ${state} · head seq ${line.headSeq}${fresh} · ${when}`;
      });
      return [header, ...lines].join(`
`);
    }
  }));
  register?.(defineTool({
    name: "session_message",
    description: MESSAGE_DESCRIPTION,
    parameters: {
      sessionId: { type: "string", required: true, description: "The Session to send into: an id this harness already knows. No new Session is made; an unknown id is refused." },
      message: { type: "string", required: true, description: 'The message to deliver into that Session. If the harness reports the Session as running, it is spliced into the turn in flight (mode "steer") and read on the next step. If the harness reports it as idle, it is queued back into the same Session for its next turn (mode "queue"), without opening another Session or replaying history. If the harness does not report the state, the message is sent with "steer" and the result says the state is unknown.' }
    },
    output,
    async execute(args) {
      try {
        return formatMessage(await messageSessionIn(resolveServices(ctx), args));
      } catch (error) {
        if (error instanceof SessionCreateError)
          return `Could not send into the Session: ${error.message}`;
        const reason = error instanceof Error ? error.message : String(error);
        return `Could not send into the Session: ${reason}`;
      }
    }
  }));
  refreshCreateDescription(createTool, ctx, presetState);
  installPanel(ctx);
  installDispatchNotify(ctx);
  installTurnReminder(ctx);
  installAutoResume(ctx);
}
export {
  name,
  inject,
  apply,
  WORKSESSION_IDENTITY_SERVICE
};
