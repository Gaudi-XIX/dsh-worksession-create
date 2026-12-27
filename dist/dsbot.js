// src/dsbot/index.ts
import { Service } from "@deepseek-ai/cordis";
import { homedir as homedir2 } from "node:os";

// src/bot-state.ts
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
function defaultBotStatePath(env = process.env, home = homedir()) {
  const explicit = (env.DSH_BOT_STATE_PATH ?? "").trim();
  if (explicit !== "")
    return explicit;
  const root = (env.DSH_HOME ?? "").trim() || join(home, ".dsh");
  return join(root, "bot", "state.json");
}
function readBotState(path) {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    const bots = parsed?.bots;
    if (typeof bots !== "object" || bots === null || Array.isArray(bots))
      return;
    return { bots };
  } catch {
    return;
  }
}
function currentSessionOf(bot) {
  const sessionId = bot?.sessionId;
  return typeof sessionId === "string" ? sessionId : "";
}
function botNameOf(bot, fallbackId) {
  const name = bot?.name;
  return typeof name === "string" && name !== "" ? name : fallbackId;
}
function loadBotState(opts) {
  return readBotState(opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home));
}
function mainBotSessionIds(opts = {}) {
  const ids = new Set;
  const state = loadBotState(opts);
  if (state === undefined)
    return ids;
  for (const bot of Object.values(state.bots)) {
    const sessionId = currentSessionOf(bot);
    if (sessionId !== "")
      ids.add(sessionId);
  }
  return ids;
}
function isMainBotSession(sessionId, opts = {}) {
  const wanted = (sessionId ?? "").trim();
  if (wanted === "")
    return false;
  return mainBotSessionIds(opts).has(wanted);
}
function resolveBotOfSession(sessionId, opts = {}) {
  const wanted = (sessionId ?? "").trim();
  if (wanted === "")
    return;
  const state = loadBotState(opts);
  if (state === undefined)
    return;
  const bots = Object.entries(state.bots).filter(([, bot2]) => typeof bot2 === "object" && bot2 !== null);
  for (const [botId2, bot2] of bots) {
    if (currentSessionOf(bot2) === wanted) {
      return { botId: botId2, botName: botNameOf(bot2, botId2), sessionId: wanted, matchedBy: "current" };
    }
  }
  const segmentHits = [];
  for (const [botId2, bot2] of bots) {
    const segments = Array.isArray(bot2.segments) ? bot2.segments : [];
    const hit = segments.some((segment) => typeof segment === "object" && segment !== null && segment.sessionId === wanted);
    if (hit)
      segmentHits.push([botId2, bot2]);
  }
  if (segmentHits.length !== 1)
    return;
  const [botId, bot] = segmentHits[0];
  const current = currentSessionOf(bot);
  if (current === "")
    return;
  return { botId, botName: botNameOf(bot, botId), sessionId: current, matchedBy: "segments" };
}

// src/dsbot/identity.ts
class IdentityResolver {
  opts;
  constructor(opts = {}) {
    this.opts = opts;
  }
  statePath() {
    return this.opts.botStatePath ?? defaultBotStatePath(this.opts.env, this.opts.home);
  }
  resolveReturnTarget(ref) {
    const trimmed = (ref ?? "").trim();
    if (trimmed === "")
      return;
    const state = readBotState(this.statePath());
    if (state !== undefined) {
      const lower = trimmed.toLowerCase();
      for (const [id, bot] of Object.entries(state.bots)) {
        const name = typeof bot?.name === "string" ? bot.name : "";
        const role = typeof bot?.role === "string" ? bot.role : "";
        const aliases = Array.isArray(bot?.aliases) ? bot.aliases : [];
        const matches = id.toLowerCase() === lower || name.toLowerCase() === lower || role.toLowerCase() === lower || currentSessionOf(bot).toLowerCase() === lower || aliases.some((alias) => typeof alias === "string" && alias.toLowerCase() === lower);
        if (matches) {
          const idStr = typeof bot?.id === "string" ? bot.id : "";
          const targetSession = currentSessionOf(bot) || idStr || id;
          return { sessionId: targetSession, botName: name || id, botId: id };
        }
      }
    }
    if (trimmed.startsWith("session-"))
      return { sessionId: trimmed };
    return;
  }
  resolveDispatchingBot(sessionId) {
    const found = resolveBotOfSession(sessionId, this.opts);
    if (found === undefined)
      return;
    return { botId: found.botId, botName: found.botName };
  }
  isCurrentBotSession(sessionId) {
    return isMainBotSession(sessionId, this.opts);
  }
  resolveReceiptTarget(record) {
    const ledgerId = typeof record?.dispatcherSessionId === "string" ? record.dispatcherSessionId : "";
    const refValue = typeof record?.dispatcherRef === "string" ? record.dispatcherRef : "";
    const legacyValue = typeof record?.dispatcherBotId === "string" ? record.dispatcherBotId : "";
    const recordedBotId = refValue !== "" ? refValue : legacyValue;
    if (recordedBotId !== "") {
      const state = readBotState(this.statePath());
      const bot = state?.bots[recordedBotId];
      const current = currentSessionOf(bot);
      if (bot !== undefined && typeof bot === "object" && current !== "") {
        return {
          sessionId: current,
          botId: recordedBotId,
          botName: botNameOf(bot, recordedBotId),
          botKnown: true,
          authoritative: true,
          source: "bot-id"
        };
      }
      return { sessionId: ledgerId, botId: recordedBotId, botKnown: true, authoritative: false, source: "bot-id" };
    }
    if (ledgerId === "")
      return { sessionId: "", botKnown: false, authoritative: false, source: "legacy" };
    const bySession = resolveBotOfSession(ledgerId, this.opts);
    if (bySession === undefined)
      return { sessionId: ledgerId, botKnown: false, authoritative: false, source: "legacy" };
    return {
      sessionId: bySession.sessionId,
      botId: bySession.botId,
      botName: bySession.botName,
      botKnown: true,
      authoritative: true,
      source: bySession.matchedBy === "current" ? "current-session" : "segments"
    };
  }
}
function createIdentity(opts = {}) {
  return new IdentityResolver(opts);
}

// src/dsbot/index.ts
var WORKSESSION_IDENTITY_SERVICE = "worksession-identity";

class WorksessionIdentityService extends Service {
  impl = createIdentity();
  constructor(ctx) {
    super(ctx, WORKSESSION_IDENTITY_SERVICE);
  }
  resolveReturnTarget(ref) {
    return this.impl.resolveReturnTarget(ref);
  }
  resolveDispatchingBot(sessionId) {
    return this.impl.resolveDispatchingBot(sessionId);
  }
  resolveReceiptTarget(record) {
    return this.impl.resolveReceiptTarget(record);
  }
  isCurrentBotSession(sessionId) {
    return this.impl.isCurrentBotSession(sessionId);
  }
}
function dsbotIdentityAvailable(env = process.env, home = homedir2()) {
  return readBotState(defaultBotStatePath(env, home)) !== undefined;
}
function installDsbotIdentity(ctx) {
  try {
    if (!dsbotIdentityAvailable())
      return false;
    const host = ctx;
    if (typeof host.plugin !== "function")
      return false;
    host.plugin(WorksessionIdentityService);
    return true;
  } catch {
    return false;
  }
}

// src/dsbot/entry.ts
var name = "dsh-worksession-create/dsbot";
function apply(ctx) {
  installDsbotIdentity(ctx);
}
export {
  name,
  apply
};
