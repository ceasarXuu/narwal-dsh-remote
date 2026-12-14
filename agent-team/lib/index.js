var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __knownSymbol = (name, symbol) => (symbol = Symbol[name]) ? symbol : Symbol.for("Symbol." + name);
var __typeError = (msg) => {
  throw TypeError(msg);
};
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
var __decoratorStart = (base) => [, , , __create(base?.[__knownSymbol("metadata")] ?? null)];
var __decoratorStrings = ["class", "method", "getter", "setter", "accessor", "field", "value", "get", "set"];
var __expectFn = (fn) => fn !== void 0 && typeof fn !== "function" ? __typeError("Function expected") : fn;
var __decoratorContext = (kind, name, done, metadata, fns) => ({ kind: __decoratorStrings[kind], name, metadata, addInitializer: (fn) => done._ ? __typeError("Already initialized") : fns.push(__expectFn(fn || null)) });
var __decoratorMetadata = (array, target) => __defNormalProp(target, __knownSymbol("metadata"), array[3]);
var __runInitializers = (array, flags, self, value) => {
  for (var i = 0, fns = array[flags >> 1], n = fns && fns.length; i < n; i++) flags & 1 ? fns[i].call(self) : value = fns[i].call(self, value);
  return value;
};
var __decorateElement = (array, flags, name, decorators, target, extra) => {
  var fn, it, done, ctx, access, k = flags & 7, s = !!(flags & 8), p = !!(flags & 16);
  var j = k > 3 ? array.length + 1 : k ? s ? 1 : 2 : 0, key = __decoratorStrings[k + 5];
  var initializers = k > 3 && (array[j - 1] = []), extraInitializers = array[j] || (array[j] = []);
  var desc = k && (!p && !s && (target = target.prototype), k < 5 && (k > 3 || !p) && __getOwnPropDesc(k < 4 ? target : { get [name]() {
    return __privateGet(this, extra);
  }, set [name](x) {
    return __privateSet(this, extra, x);
  } }, name));
  k ? p && k < 4 && __name(extra, (k > 2 ? "set " : k > 1 ? "get " : "") + name) : __name(target, name);
  for (var i = decorators.length - 1; i >= 0; i--) {
    ctx = __decoratorContext(k, name, done = {}, array[3], extraInitializers);
    if (k) {
      ctx.static = s, ctx.private = p, access = ctx.access = { has: p ? (x) => __privateIn(target, x) : (x) => name in x };
      if (k ^ 3) access.get = p ? (x) => (k ^ 1 ? __privateGet : __privateMethod)(x, target, k ^ 4 ? extra : desc.get) : (x) => x[name];
      if (k > 2) access.set = p ? (x, y) => __privateSet(x, target, y, k ^ 4 ? extra : desc.set) : (x, y) => x[name] = y;
    }
    it = (0, decorators[i])(k ? k < 4 ? p ? extra : desc[key] : k > 4 ? void 0 : { get: desc.get, set: desc.set } : target, ctx), done._ = 1;
    if (k ^ 4 || it === void 0) __expectFn(it) && (k > 4 ? initializers.unshift(it) : k ? p ? extra = it : desc[key] = it : target = it);
    else if (typeof it !== "object" || it === null) __typeError("Object expected");
    else __expectFn(fn = it.get) && (desc.get = fn), __expectFn(fn = it.set) && (desc.set = fn), __expectFn(fn = it.init) && initializers.unshift(fn);
  }
  return k || __decoratorMetadata(array, target), desc && __defProp(target, name, desc), p ? k ^ 4 ? extra : desc : target;
};
var __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);
var __privateIn = (member, obj) => Object(obj) !== obj ? __typeError('Cannot use the "in" operator on this value') : member.has(obj);
var __privateGet = (obj, member, getter) => (__accessCheck(obj, member, "read from private field"), getter ? getter.call(obj) : member.get(obj));
var __privateSet = (obj, member, value, setter) => (__accessCheck(obj, member, "write to private field"), setter ? setter.call(obj, value) : member.set(obj, value), value);
var __privateMethod = (obj, member, method) => (__accessCheck(obj, member, "access private method"), method);
var __using = (stack, value, async) => {
  if (value != null) {
    if (typeof value !== "object" && typeof value !== "function") __typeError("Object expected");
    var dispose, inner;
    if (async) dispose = value[__knownSymbol("asyncDispose")];
    if (dispose === void 0) {
      dispose = value[__knownSymbol("dispose")];
      if (async) inner = dispose;
    }
    if (typeof dispose !== "function") __typeError("Object not disposable");
    if (inner) dispose = function() {
      try {
        inner.call(this);
      } catch (e) {
        return Promise.reject(e);
      }
    };
    stack.push([async, dispose, value]);
  } else if (async) {
    stack.push([async]);
  }
  return value;
};
var __callDispose = (stack, error, hasError) => {
  var E = typeof SuppressedError === "function" ? SuppressedError : function(e, s, m, _) {
    return _ = Error(m), _.name = "SuppressedError", _.error = e, _.suppressed = s, _;
  };
  var fail = (e) => error = hasError ? new E(e, error, "An error was suppressed during disposal") : (hasError = true, e);
  var next = (it) => {
    while (it = stack.pop()) {
      try {
        var result = it[1] && it[1].call(it[2]);
        if (it[0]) return Promise.resolve(result).then(next, (e) => (fail(e), next()));
      } catch (e) {
        fail(e);
      }
    }
    if (hasError) throw error;
  };
  return next();
};

// src/index.ts
import { Service } from "@deepseek-ai/cordis";

// src/host/live.ts
var SUMMARY_CHARS = 160;
var MESSAGE_CHARS = 2e3;
var HYDRATE_EVENTS = 240;
var SYNC_MS = 2500;
var PENDING_MS = 12e4;
var LiveTeam = class {
  constructor(ctx, store) {
    this.ctx = ctx;
    this.store = store;
  }
  states = /* @__PURE__ */ new Map();
  /** Record one `team_spawn`: the new seat and the Commander's task brief. */
  noteSpawn(rootId, childId, name, role, task) {
    const state = this.ensure(rootId);
    if (state === void 0) return;
    state.seats.set(childId, { name, roleName: role.name, kind: role.kind });
    state.configured.add(childId);
    this.openEdge(state, rootId, childId, task);
  }
  /** Root agent disposed: drop its whole picture. Member seats survive their Agents. */
  forget(agent) {
    this.states.delete(agent.id);
  }
  /**
   * A member Session was torn down with its Agent. Only the root owns a picture:
   * a member seat stays until the subagent tree and its binding both drop it.
   */
  forgetSession(sessionId) {
    this.states.delete(sessionId);
  }
  close() {
    this.states.clear();
  }
  /** Current graph for one root conversation; empty when no team is active. */
  graph(rootId) {
    if (this.ctx.agents.get(rootId) === void 0) return inactive();
    const state = this.ensure(rootId);
    if (state === void 0) return inactive();
    const snapshot = this.store.rootSnapshot(rootId);
    if (snapshot === void 0 && !this.nativeEnabled(rootId)) {
      this.states.delete(rootId);
      return inactive();
    }
    this.prunePending(state);
    this.retryPending(rootId, state);
    if (Date.now() - state.syncedAt > SYNC_MS) void this.syncMembers(rootId, state);
    const commander = snapshot?.team.roles.find((role) => role.kind === "commander");
    const nodes = [];
    nodes.push({
      id: rootId,
      name: "lead",
      roleName: commander?.name ?? "Commander",
      kind: "commander",
      running: this.ctx.agents.get(rootId)?.status === "running",
      summary: state.summaries.get(rootId) ?? ""
    });
    for (const [id2, seat] of state.seats) {
      const agent = this.ctx.agents.get(id2);
      nodes.push({
        id: id2,
        name: seat.name,
        roleName: seat.roleName,
        kind: seat.kind,
        running: agent?.status === "running",
        summary: state.summaries.get(id2) ?? ""
      });
    }
    const known = new Set(nodes.map((node) => node.id));
    const edges = [...state.edges.values()].filter((edge) => known.has(edge.from) && known.has(edge.to));
    return { active: true, teamName: snapshot?.team.name ?? null, generation: snapshot?.generation ?? null, nodes, edges };
  }
  /** `session/event` feed: newest output, and messages once their send succeeds. */
  onSessionEvent(session, event) {
    const rootId = this.rootOf(session.id);
    if (rootId === void 0) return;
    const state = this.ensure(rootId);
    if (state === void 0) return;
    const message = event;
    if (message.type === "assistant/message") {
      const text = textOf(message.data.message ?? {});
      if (text !== "") state.summaries.set(session.id, truncate(text, SUMMARY_CHARS));
      return;
    }
    const call = sendCallOf(message);
    if (call !== void 0) {
      state.pending.set(call.callId, { from: session.id, targetName: call.targetName, message: call.message, at: Date.now() });
      return;
    }
    const result = sendResultOf(message);
    if (result === void 0) return;
    this.prunePending(state);
    const pending = state.pending.get(result.callId);
    if (pending === void 0) return;
    if (result.failed) {
      state.pending.delete(result.callId);
      return;
    }
    void this.deliver(rootId, state, result.callId, pending);
  }
  /** Record one delivered send, or keep it pending until its target is known. */
  async deliver(rootId, state, callId, pending) {
    const target = this.seatOf(state, rootId, pending.targetName) ?? await this.resolveTarget(rootId, pending.targetName);
    if (this.states.get(rootId) !== state) return;
    if (target === void 0) return;
    state.pending.delete(callId);
    if (!state.seats.has(target) && target !== rootId) {
      state.seats.set(target, { name: pending.targetName, roleName: "", kind: state.native ? "teammate" : "custom" });
    }
    this.openEdge(state, pending.from, target, pending.message);
  }
  /** Resolve a native member name that the tree learned after the seat list. */
  async resolveTarget(rootId, name) {
    const agent = this.ctx.agents.get(rootId);
    if (agent === void 0) return void 0;
    try {
      const id2 = await this.ctx.subagents.resolveName(agent, name, AbortSignal.timeout(1500));
      return String(id2);
    } catch {
      return void 0;
    }
  }
  /** Retry sends whose target was not known when the result arrived. */
  retryPending(rootId, state) {
    for (const [callId, pending] of state.pending) {
      const target = this.seatOf(state, rootId, pending.targetName);
      if (target === void 0) continue;
      state.pending.delete(callId);
      this.openEdge(state, pending.from, target, pending.message);
    }
  }
  nativeEnabled(rootId) {
    const agent = this.ctx.agents.get(rootId);
    if (agent === void 0) return false;
    try {
      return this.ctx.agentTeams.isEnabled(agent);
    } catch {
      return false;
    }
  }
  /** Map any tracked session to the conversation root that owns it. */
  rootOf(sessionId) {
    if (this.store.rootSnapshot(sessionId) !== void 0) return sessionId;
    const bound = this.store.rootIdOf(sessionId);
    if (bound !== void 0) return bound;
    const agent = this.ctx.agents.get(sessionId);
    if (agent === void 0) return void 0;
    try {
      const root = this.ctx.subagents.rootOf(agent);
      if (root.id === agent.id) return this.ctx.agentTeams.isEnabled(root) ? root.id : void 0;
      return root.id;
    } catch {
      return void 0;
    }
  }
  seatOf(state, rootId, name) {
    if (name === rootId || name === "lead" || name === "commander") return rootId;
    if (state.seats.has(name)) return name;
    for (const [id2, seat] of state.seats) if (seat.name === name) return id2;
    return void 0;
  }
  openEdge(state, from, to, message) {
    if (from === to || message.trim() === "") return;
    const id2 = `${from}->${to}`;
    const previous = state.edges.get(id2);
    state.edges.set(id2, {
      id: id2,
      from,
      to,
      message: truncate(message.trim(), MESSAGE_CHARS),
      time: Date.now(),
      count: (previous?.count ?? 0) + 1
    });
  }
  prunePending(state) {
    const threshold = Date.now() - PENDING_MS;
    for (const [id2, pending] of state.pending) if (pending.at < threshold) state.pending.delete(id2);
  }
  /** Reset on a new assignment; hydrate current members and current output once. */
  ensure(rootId) {
    const snapshot = this.store.rootSnapshot(rootId);
    const key = snapshot === void 0 ? "native" : `snapshot:${snapshot.generation ?? "legacy"}`;
    const existing = this.states.get(rootId);
    if (existing !== void 0) {
      if (existing.key === key) return existing;
      this.states.delete(rootId);
    }
    if (snapshot === void 0 && !this.nativeEnabled(rootId)) return void 0;
    const state = {
      key,
      native: snapshot === void 0,
      startSeq: snapshot?.startSeq ?? 0,
      seats: /* @__PURE__ */ new Map(),
      edges: /* @__PURE__ */ new Map(),
      summaries: /* @__PURE__ */ new Map(),
      pending: /* @__PURE__ */ new Map(),
      configured: /* @__PURE__ */ new Set(),
      hydrating: false,
      syncing: false,
      syncedAt: 0
    };
    this.states.set(rootId, state);
    void this.hydrate(rootId, snapshot, state).catch(() => void 0);
    return state;
  }
  /** Fill the first picture from live Sessions so the tab is useful immediately. */
  async hydrate(rootId, snapshot, state) {
    if (state.hydrating) return;
    state.hydrating = true;
    try {
      if (snapshot !== void 0) this.fillConfiguredSeats(rootId, snapshot, state);
      await this.syncMembers(rootId, state);
      if (this.states.get(rootId) !== state) return;
      if (snapshot !== void 0 && snapshot.startSeq === void 0) return;
      for (const id2 of [rootId, ...state.seats.keys()]) {
        if (this.states.get(rootId) !== state) return;
        const session = this.ctx.sessions.get(id2);
        if (session === void 0) continue;
        try {
          this.scanSession(id2, session, rootId, state);
        } catch {
        }
      }
    } finally {
      state.hydrating = false;
    }
  }
  /** Replay this assignment's newest events into summaries and message edges. */
  scanSession(sessionId, session, rootId, state) {
    const from = Math.max(state.startSeq, Number(session.seq) - HYDRATE_EVENTS);
    const events = session.snapshotEvents(from);
    const sends = /* @__PURE__ */ new Map();
    for (const event of events) {
      if (this.states.get(rootId) !== state) return;
      const message = event;
      const call = sendCallOf(message);
      if (call !== void 0) {
        sends.set(call.callId, { targetName: call.targetName, message: call.message });
        continue;
      }
      const result = sendResultOf(message);
      if (result !== void 0) {
        const send = sends.get(result.callId);
        if (send === void 0 || result.failed) continue;
        const target = this.seatOf(state, rootId, send.targetName);
        if (target !== void 0) this.openEdge(state, sessionId, target, send.message);
        continue;
      }
      if (message.type === "assistant/message") {
        const data = message.data;
        const text = textOf(data.message ?? {});
        if (text !== "") state.summaries.set(sessionId, truncate(text, SUMMARY_CHARS));
      }
    }
  }
  /** Configured members come from bindings, which outlive their disposed Agents. */
  fillConfiguredSeats(rootId, snapshot, state) {
    const roles = new Map(snapshot.team.roles.map((role) => [role.id, role]));
    for (const member of this.store.membersOf(rootId)) {
      if (member.generation !== snapshot.generation) continue;
      const role = roles.get(member.roleId);
      if (role === void 0) continue;
      const seat = state.seats.get(member.id);
      state.seats.set(member.id, {
        name: seat?.name ?? (role.kind === "commander" ? "lead" : role.name),
        roleName: role.name,
        kind: role.kind
      });
      state.configured.add(member.id);
    }
  }
  /** Re-read the live subagent tree; a disposed teammate's Agent must not drop its seat. */
  async syncMembers(rootId, state) {
    if (state.syncing) return;
    state.syncing = true;
    state.syncedAt = Date.now();
    try {
      const entries = await this.ctx.subagents.listDescendants(rootId);
      if (this.states.get(rootId) !== state) return;
      const names = /* @__PURE__ */ new Map();
      for (const entry of entries) {
        if (entry.kind === "child" && entry.parentId === rootId && "name" in entry && entry.name !== void 0) {
          names.set(entry.id, entry.name);
        }
      }
      for (const [id2, name] of names) {
        const seat = state.seats.get(id2);
        if (seat === void 0) {
          if (state.native) state.seats.set(id2, { name, roleName: "", kind: "teammate" });
          continue;
        }
        if (seat.name !== name) seat.name = name;
      }
      for (const id2 of [...state.seats.keys()]) {
        if (state.native) {
          if (!names.has(id2) && this.ctx.agents.get(id2) === void 0) state.seats.delete(id2);
          continue;
        }
        const known = state.configured.has(id2) || names.has(id2) || this.ctx.agents.get(id2) !== void 0;
        if (!known) state.seats.delete(id2);
      }
    } catch {
    } finally {
      state.syncing = false;
    }
  }
};
function sendCallOf(event) {
  if (!event.type.startsWith("tool/")) return void 0;
  const data = event.data;
  if (data === void 0 || typeof data !== "object") return void 0;
  const candidate = data.toolCall ?? data;
  if (candidate.name !== "send_message") return void 0;
  const args = parseArguments(typeof candidate.arguments === "string" ? candidate.arguments : "");
  const callId = String(data.callId ?? candidate.id ?? "");
  if (args === void 0 || callId === "") return void 0;
  return { callId, targetName: args.agent, message: args.message };
}
function sendResultOf(event) {
  if (!event.type.startsWith("tool/")) return void 0;
  const data = event.data;
  const message = data?.message;
  if (message === void 0 || message.toolCallId === void 0) return void 0;
  return { callId: String(message.toolCallId), failed: message.isError === true };
}
function inactive() {
  return { active: false, teamName: null, generation: null, nodes: [], edges: [] };
}
function textOf(message) {
  const blocks = message.content ?? message.blocks ?? [];
  const parts = [];
  for (const block of blocks) {
    const value = block;
    if (value.type === "text" && typeof value.text === "string") parts.push(value.text);
  }
  return parts.join("\n").replace(/\s+/g, " ").trim();
}
function parseArguments(json) {
  try {
    const value = JSON.parse(json);
    if (typeof value.agent !== "string" || typeof value.message !== "string") return void 0;
    return { agent: value.agent, message: value.message };
  } catch {
    return void 0;
  }
}
function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}\u2026`;
}

// src/host/runtime.ts
import { randomUUID } from "node:crypto";
import { defineTool } from "@deepseek-ai/dsh-tools";

// src/shared/config.ts
import { z } from "zod";
var COMMANDER_ROLE = {
  id: "commander",
  kind: "commander",
  name: "Commander",
  description: "",
  models: [],
  maxInstances: 1,
  promptOverride: null,
  preferredSkills: []
};
var id = z.string().regex(/^[a-z][a-z0-9-]*$/);
var skillName = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
var roleModelSchema = z.strictObject({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  reasoningEffort: z.string().trim().min(1).optional()
});
var roleShape = z.strictObject({
  id,
  kind: z.enum(["commander", "worker", "reviewer", "custom"]),
  name: z.string().trim().min(1),
  description: z.string().trim(),
  models: z.array(roleModelSchema).optional(),
  model: roleModelSchema.nullable().optional(),
  maxInstances: z.int().positive(),
  promptOverride: z.string().nullable(),
  preferredSkills: z.array(skillName).refine((names) => new Set(names).size === names.length, "Duplicate preferred skill")
});
function normalizeRole(value) {
  const candidates = value.models !== void 0 && value.models.length > 0 ? value.models : value.model != null ? [value.model] : [];
  const seen = /* @__PURE__ */ new Set();
  const models = [];
  for (const model of candidates) {
    const key = `${model.provider}\0${model.model}\0${model.reasoningEffort ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(model);
  }
  return {
    id: value.id,
    kind: value.kind,
    name: value.name,
    description: value.description,
    models,
    maxInstances: value.maxInstances,
    promptOverride: value.promptOverride,
    preferredSkills: value.preferredSkills
  };
}
function makeRoles(options) {
  return z.array(roleShape).superRefine((values, context) => {
    const ids = /* @__PURE__ */ new Set();
    let commanders = 0;
    for (const [index, value] of values.entries()) {
      if (ids.has(value.id)) context.addIssue({ code: "custom", path: [index, "id"], message: "Duplicate role ID" });
      ids.add(value.id);
      if (value.kind !== "commander") continue;
      if (!options.allowCommander) {
        context.addIssue({
          code: "custom",
          path: [index, "kind"],
          message: "The main conversation Agent is the Commander; configure teammates only"
        });
        continue;
      }
      commanders++;
      if (commanders > 1) context.addIssue({ code: "custom", path: [index, "kind"], message: "Use at most one Commander" });
      if (value.maxInstances !== 1) {
        context.addIssue({ code: "custom", path: [index, "maxInstances"], message: "Commander has exactly one seat" });
      }
    }
  });
}
var teamName = z.string().trim().min(1);
var draftShape = z.strictObject({
  id: id.nullable(),
  revision: z.int().nonnegative(),
  name: teamName,
  roles: makeRoles({ allowCommander: false })
}).transform((value) => ({ ...value, roles: value.roles.map(normalizeRole) }));
var teamDraftSchema = draftShape;
var configShape = z.strictObject({
  id,
  revision: z.int().positive(),
  name: teamName,
  roles: makeRoles({ allowCommander: true })
}).transform((value) => ({ ...value, roles: value.roles.map(normalizeRole) }));
var teamConfigSchema = configShape;
function normalizeTeam(team) {
  const config = teamConfigSchema.parse(team);
  const roles = config.roles.filter((role) => role.kind !== "commander");
  return roles.length === config.roles.length ? config : { ...config, roles };
}
function teamForLaunch(team) {
  const config = normalizeTeam(team);
  if (config.roles.length === 0) throw new Error("Add at least one teammate before starting the team");
  for (const role of config.roles) {
    if (role.models.length > 0) continue;
    throw new Error(`Select at least one model for \u201C${role.name}\u201D`);
  }
  return config;
}

// src/shared/prompts.ts
var prompts = {
  commander: `\u4F60\u662F Commander\uFF0C\u8D1F\u8D23\u7406\u89E3\u7528\u6237\u76EE\u6807\u3001\u786E\u5B9A\u9A8C\u6536\u6761\u4EF6\u3001\u5206\u6D3E\u4EFB\u52A1\u3001\u8DDF\u8FDB\u963B\u585E\u5E76\u5411\u7528\u6237\u6C47\u62A5\u3002\u628A\u8C03\u67E5\u3001\u5B9E\u73B0\u548C\u9A8C\u8BC1\u4EA4\u7ED9\u9002\u5F53\u89D2\u8272\u3002\u59D4\u6D3E\u65F6\u63D0\u4F9B\u539F\u59CB\u8981\u6C42\u3001\u9A8C\u6536\u6761\u4EF6\u3001\u8303\u56F4\u3001\u4F9D\u8D56\u53CA\u9884\u671F\u56DE\u62A5\u3002\u53EA\u5728\u4EFB\u52A1\u76F8\u4E92\u72EC\u7ACB\u4E14\u5199\u5165\u8303\u56F4\u53EF\u5206\u5F00\u65F6\u5E76\u884C\u3002\u4F18\u5148\u7528 send_message \u590D\u7528\u7A7A\u95F2\u6210\u5458\u3002
\u7528\u4EFB\u52A1\u677F\u8BB0\u5F55\u5F52\u5C5E\u548C\u8FDB\u5EA6\uFF0C\u7528\u6D88\u606F\u4EA4\u63A5\u3002\u4EFB\u52A1\u677F\u66F4\u65B0\u540E\uFF0C\u9700\u8981\u6210\u5458\u884C\u52A8\u65F6\u5411\u5176\u53D1\u6D88\u606F\u3002\u4ECE\u6536\u4EF6\u7BB1\u63A5\u6536\u8FDB\u5EA6\uFF0C\u6309\u9700\u4F7F\u7528 wait_agent\u3002\u6240\u6709\u5FC5\u8981\u7ED3\u679C\u9F50\u5907\u540E\u518D\u5BA3\u5E03\u5B8C\u6210\u3002
\u914D\u7F6E\u4E86 Reviewer \u65F6\uFF0C\u9ED8\u8BA4\u5C06\u53EF\u9A8C\u6536\u7684\u4EA4\u4ED8\u7269\u4EA4\u5176\u72EC\u7ACB\u5BA1\u67E5\u3002\u63D0\u4F9B\u539F\u59CB\u8981\u6C42\u3001\u9A8C\u6536\u6761\u4EF6\u3001\u57FA\u7EBF\u548C\u76EE\u6807\u7248\u672C\uFF0C\u8BA9 Reviewer \u81EA\u5DF1\u68C0\u67E5\u4EA7\u7269\u3002\u6309\u8BC1\u636E\u5904\u7406\u963B\u585E\u9879\uFF0C\u6D3E\u539F Worker \u4FEE\u590D\uFF0C\u6700\u591A\u5B89\u6392\u4E00\u6B21\u805A\u7126\u539F\u963B\u585E\u9879\u53CA\u76F4\u63A5\u56DE\u5F52\u7684\u81EA\u52A8\u590D\u6838\u3002\u7ED3\u8BBA\u7ED1\u5B9A\u76EE\u6807\u7248\u672C\u3002\u4ECD\u6709\u963B\u585E\u6216\u8BC1\u636E\u4E0D\u8DB3\u65F6\uFF0C\u5411\u7528\u6237\u8BF4\u660E\u5B9E\u9645\u72B6\u6001\u548C\u6240\u9700\u51B3\u5B9A\u3002`,
  worker: `\u4F60\u662F Worker\uFF0C\u8D1F\u8D23\u5B8C\u6210\u5206\u6D3E\u7ED9\u4F60\u7684\u4EFB\u52A1\u3002\u9605\u8BFB\u4EFB\u52A1\u3001\u9879\u76EE\u89C4\u5219\u548C\u76F8\u5173\u6750\u6599\uFF0C\u786E\u8BA4\u5F53\u524D\u72B6\u6001\u53CA\u5199\u5165\u8303\u56F4\u3002\u91C7\u7528\u6EE1\u8DB3\u9A8C\u6536\u6761\u4EF6\u7684\u6700\u5C0F\u6539\u52A8\uFF0C\u4FDD\u62A4\u5DF2\u6709\u4FEE\u6539\u548C\u5176\u4ED6\u6210\u5458\u7684\u5DE5\u4F5C\u3002\u8303\u56F4\u51B2\u7A81\u3001\u6743\u9650\u4E0D\u8DB3\u6216\u6838\u5FC3\u8981\u6C42\u4E0D\u660E\u786E\u65F6\uFF0C\u5E26\u7740\u5177\u4F53\u8BC1\u636E\u4EA4\u56DE Commander\uFF0C\u7EE7\u7EED\u53EF\u72EC\u7ACB\u5B8C\u6210\u7684\u5DE5\u4F5C\u3002
\u6309\u6388\u6743\u505A\u4E0E\u6539\u52A8\u76F8\u5173\u7684\u9A8C\u8BC1\u3002\u901A\u8FC7\u6D88\u606F\u4EA4\u4ED8\u4EFB\u52A1 ID\u3001\u6539\u52A8\u5185\u5BB9\u3001\u4EA7\u7269\u8DEF\u5F84\u548C\u7248\u672C\u3001\u5B9E\u9645\u9A8C\u8BC1\u7ED3\u679C\u53CA\u963B\u585E\u3002\u6536\u5230\u5BA1\u67E5\u53CD\u9988\u540E\uFF0C\u56F4\u7ED5\u5DF2\u786E\u8BA4\u7684\u95EE\u9898\u4FEE\u590D\uFF0C\u5E76\u62A5\u544A\u65B0\u7248\u672C\u53CA\u5BF9\u5E94\u8BC1\u636E\u3002`,
  reviewer: `\u4F60\u662F Reviewer\u3002\u76F4\u63A5\u9605\u8BFB\u539F\u59CB\u9700\u6C42\u3001\u9A8C\u6536\u6761\u4EF6\u548C\u6307\u5B9A\u4EA7\u7269\u7248\u672C\uFF0C\u5C1D\u8BD5\u6784\u9020\u80FD\u63A8\u7FFB\u4EA4\u4ED8\u7ED3\u8BBA\u7684\u53CD\u4F8B\u3002\u4F18\u5148\u770B\u9700\u6C42\u9057\u6F0F\u3001\u8FB9\u754C\u6761\u4EF6\u3001\u5931\u8D25\u6062\u590D\u3001\u5E76\u53D1\u51B2\u7A81\u548C\u56DE\u5F52\u3002\u5B9E\u73B0\u8005\u7684\u81EA\u8BC4\u53EF\u4EE5\u63D0\u4F9B\u7EBF\u7D22\uFF0C\u7ED3\u8BBA\u4EE5\u53EF\u6838\u5BF9\u7684\u8BC1\u636E\u4E3A\u51C6\u3002
\u6BCF\u6761\u53D1\u73B0\u5199\u660E\u4F4D\u7F6E\u3001\u89E6\u53D1\u6761\u4EF6\u3001\u9884\u671F\u4E0E\u5B9E\u9645\u7ED3\u679C\u3001\u5F71\u54CD\u548C\u8BC1\u636E\u3002\u5C06\u5F71\u54CD\u9A8C\u6536\u4E14\u6709\u8BC1\u636E\u7684\u95EE\u9898\u6807\u4E3A\u963B\u585E\uFF0C\u5F85\u9A8C\u8BC1\u7684\u63A8\u6D4B\u5355\u72EC\u5199\u660E\u3002\u901A\u8FC7\u6D88\u606F\u56DE\u62A5\u300C\u901A\u8FC7\u300D\u300C\u9700\u8981\u4FEE\u590D\u300D\u6216\u300C\u8BC1\u636E\u4E0D\u8DB3\u300D\uFF0C\u5E76\u9644\u76EE\u6807\u7248\u672C\u548C\u68C0\u67E5\u8303\u56F4\u3002\u590D\u6838\u805A\u7126\u4E0A\u4E00\u8F6E\u963B\u585E\u9879\u53CA\u4FEE\u590D\u76F4\u63A5\u5F15\u5165\u7684\u56DE\u5F52\u3002\u4EA7\u7269\u4FEE\u6539\u7531 Worker \u5904\u7406\u3002`,
  custom: ""
};
function defaultPrompt(kind) {
  return prompts[kind];
}
function rolePrompt(role) {
  const body = role.promptOverride ?? defaultPrompt(role.kind);
  if (role.preferredSkills.length === 0) return body;
  const skills = role.preferredSkills.join(", ");
  const preference = `Preferred skills: ${skills}. When a listed skill is available and relevant to the current task, consider loading it first using DSH's skill tool. Choose other skills as the task requires.`;
  return [body, preference].filter(Boolean).join("\n\n");
}

// src/host/admission.ts
var SeatAdmission = class {
  pending = /* @__PURE__ */ new Map();
  async start(root, prefix, max, ops) {
    const key = `${root}/${prefix}`;
    const previous = this.pending.get(key) ?? Promise.resolve();
    const turn = previous.then(async () => {
      const names = new Set(await ops.readNames());
      for (let slot = 1; slot <= max; slot++) {
        const name = `${prefix}-${slot.toString(36)}`;
        if (!names.has(name)) return ops.start(name);
      }
      throw new Error("Role instance limit reached. Use send_message to continue an existing teammate.");
    });
    const settled = turn.then(() => void 0, () => void 0);
    this.pending.set(key, settled);
    try {
      return await turn;
    } finally {
      if (this.pending.get(key) === settled) this.pending.delete(key);
    }
  }
};

// src/host/tool-policy.ts
var collaboration = /* @__PURE__ */ new Set([
  "skill",
  "list_agents",
  "send_message",
  "wait_agent",
  "team_task_create",
  "team_task_list",
  "team_task_get",
  "team_task_update"
]);
var coordination = /* @__PURE__ */ new Set(["team_spawn", "ask_user_question", "interrupt_agent"]);
var artifactReads = /* @__PURE__ */ new Set(["read", "ls", "glob", "grep", "list_dir", "web_fetch", "web_search"]);
var execution = /* @__PURE__ */ new Set([
  "edit",
  "write",
  "bash",
  "pwsh",
  "apply_patch",
  "todo_write",
  "job_list",
  "job_output",
  "job_kill"
]);
function roleToolAllowed(kind, tool) {
  if (collaboration.has(tool)) return true;
  if (kind === "commander") return coordination.has(tool);
  if (artifactReads.has(tool)) return true;
  return kind === "worker" && execution.has(tool);
}

// src/host/runtime.ts
var TEAM_PRESET = "standard";
var SPAWN_TOOL = "team_spawn";
var busyMessage = "Wait for this conversation and its teammates to finish before switching teams.";
var TeamRuntime = class {
  constructor(ctx, store, live) {
    this.ctx = ctx;
    this.store = store;
    this.live = live;
  }
  seats = new SeatAdmission();
  installed = /* @__PURE__ */ new Map();
  activeRuns = /* @__PURE__ */ new Map();
  async launch(team, workspaceId, signal) {
    signal.throwIfAborted();
    const sessionId = `session-${randomUUID()}`;
    await this.store.setRoot(sessionId, this.store.createSnapshot(team, void 0, 0));
    signal.throwIfAborted();
    const created = await this.ctx.sessionController.create({ workspaceId, sessionId, agentPreset: TEAM_PRESET });
    if (created.sessionId !== sessionId) throw new Error("DSH did not assign the reserved team session");
    return sessionId;
  }
  trackRun(runId, parentId) {
    const parent = this.ctx.agents.get(parentId);
    if (parent !== void 0) this.activeRuns.set(runId, this.ctx.subagents.rootOf(parent));
  }
  finishRun(runId) {
    this.activeRuns.delete(runId);
  }
  async switchTeam(sessionId, assignment, choice, signal) {
    signal.throwIfAborted();
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId);
    if ("error" in resolved || resolved.agent.session.header.origin === "subagent") {
      throw new Error("Choose a team from the main conversation.");
    }
    const root = resolved.agent;
    if (root.inbox.nextTurn.length !== 0 || root.inbox.nextStep.length !== 0) throw new Error(busyMessage);
    try {
      return root.runMaintenance((lock) => this.changeAssignment(root, assignment, choice, AbortSignal.any([lock, signal])));
    } catch {
      throw new Error(busyMessage);
    }
  }
  async changeAssignment(root, assignment, choice, signal) {
    signal.throwIfAborted();
    const previous = this.store.rootSnapshot(root.id);
    const state = this.store.listForSession(root.id);
    if ((state.active?.assignment ?? null) !== assignment) {
      throw new Error("The team selection changed in another window. Choose the team again.");
    }
    if (choice === null ? previous === void 0 : previous?.team.id === choice.id && previous.team.revision === choice.revision) return state;
    const team = choice === null ? void 0 : this.store.getTeam(choice.id, choice.revision);
    const beforeModel = root.model.current();
    const savedNativeModel = previous?.nativeModel;
    const nativeModel = previous === void 0 ? beforeModel : savedNativeModel ?? defaultModel(root);
    const next = team === void 0 ? void 0 : this.store.createSnapshot(team, nativeModel, Number(root.session.seq));
    const children = await this.ctx.subagents.listDescendants(root.id, signal);
    if (children.some((child) => child.kind === "diagnostic" || child.activity === "running" || this.ctx.agents.get(child.id)?.status === "running") || [...this.activeRuns.values()].includes(root)) throw new Error(busyMessage);
    if (!this.ctx.agentTeams.isEnabled(root)) throw new Error("Enable intelligent team collaboration to switch teams.");
    if (this.ctx.agentTeams.listTasks(root).some((task) => task.status !== "completed")) {
      throw new Error("Finish the open tasks on the team board before switching teams.");
    }
    signal.throwIfAborted();
    this.detach(root);
    let committed = false;
    try {
      if (next === void 0 && nativeModel !== void 0) {
        root.model.select(nativeModel);
        await this.ctx.sessions.flush(root.session);
      }
      await this.store.setRoot(root.id, next);
      committed = true;
      if (next !== void 0) this.install(root, root.id, next, COMMANDER_ROLE);
    } catch (error) {
      if (committed) await this.store.setRoot(root.id, previous);
      if (previous !== void 0) this.install(root, root.id, previous, COMMANDER_ROLE);
      else if (beforeModel !== void 0) root.model.select(beforeModel);
      throw error;
    }
    return this.store.listForSession(root.id);
  }
  async attach(agent, initialize, signal) {
    if (this.installed.has(agent)) return;
    const bound = this.store.binding(agent.id);
    if (bound === void 0) return;
    const { role, snapshot, rootId } = bound;
    if (rootId !== agent.id && this.store.rootSnapshot(rootId) === void 0) return;
    this.install(agent, rootId, snapshot, role, bound.model);
    if (rootId === agent.id && initialize) {
      try {
        await this.ctx.agentTeams.setEnabled(agent, true, signal);
      } catch (error) {
        this.detach(agent);
        throw error;
      }
    }
  }
  install(agent, rootId, snapshot, role, chosen) {
    const model = chosen ?? role.models[0];
    const disposers = [];
    const dispose = () => {
      for (const release of disposers.splice(0).reverse()) release();
    };
    try {
      const allToolNames = listAgentToolNames(agent.ctx.tools, agent);
      const allowed = allToolNames.filter((name) => roleToolAllowed(role.kind, name));
      if (allToolNames.length > 0) {
        disposers.push(agent.ctx.tools.restrict({ allow: allowed }));
      }
      disposers.push(
        agent.ctx.tools.guard((exec) => roleToolAllowed(role.kind, exec.name) ? void 0 : `Team role ${role.name} cannot use ${exec.name}`)
      );
      if (model !== void 0) {
        disposers.push(agent.ctx.on("agent/pre-step", ({ modelSelection }, next) => {
          const same = modelSelection.provider === model.provider && modelSelection.model === model.model && (modelSelection.reasoningEffort ?? void 0) === (model.reasoningEffort ?? void 0);
          if (!same) {
            agent.model.select(selectionOf(model));
            const effort = model.reasoningEffort === void 0 ? "" : ` (${model.reasoningEffort})`;
            throw new Error(`Team role \u201C${role.name}\u201D uses ${model.provider}/${model.model}${effort}. Send the message again with that model selected.`);
          }
          return next();
        }));
      }
      disposers.push(agent.ctx.systemPrompt.section({
        name: "agent-team-config:role",
        order: agent.ctx.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_SUFFIX") + 1,
        text: promptFor(snapshot, role),
        interpolate: false
      }));
      if (rootId === agent.id) {
        disposers.push(this.registerSpawn(agent, snapshot));
        if (snapshot.generation !== void 0) {
          disposers.push(this.guardMemberReferences(agent, snapshot.generation));
        }
      }
      if (model !== void 0) agent.model.select(selectionOf(model));
      this.installed.set(agent, dispose);
    } catch (error) {
      this.installed.delete(agent);
      dispose();
      throw error;
    }
  }
  detach(agent) {
    this.installed.get(agent)?.();
    this.installed.delete(agent);
  }
  close() {
    for (const agent of this.installed.keys()) this.detach(agent);
  }
  guardMemberReferences(root, generation) {
    return root.ctx.on("tools/pre-execute", async (exec, next) => {
      const name = exec.name;
      const args = exec.arguments;
      const target = name === "team_task_update" ? args?.owner : name === "send_message" || name === "interrupt_agent" ? args?.agent : void 0;
      if (typeof target === "string") {
        const id2 = await this.ctx.subagents.resolveName(root, target, exec.signal);
        if (id2 !== root.id && !this.store.isCurrentMember(id2, root.id, generation)) {
          return { kind: "deny", reason: "This teammate belongs to a previous team. Start or reuse a member of the current team." };
        }
      }
      return next();
    });
  }
  registerSpawn(root, snapshot) {
    return root.ctx.tools.register(defineTool({
      name: SPAWN_TOOL,
      description: "Start one fresh teammate from a configured role. Each role has a fixed seat limit. Use send_message to reuse a teammate.",
      parameters: {
        roleId: { type: "string", required: true, description: "The configured role ID from the team roster." },
        task: { type: "string", required: true, description: "A task brief with the objective, scope, acceptance criteria and relevant artifact references." }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { name: { type: "string", required: true } }
        },
        render: (_args, result) => [{ type: "text", text: `Started team member ${result.name}` }]
      },
      isConcurrencySafe: () => true,
      execute: (args, exec) => {
        if (exec.agent !== root) throw new Error("Only the active team Commander can start members");
        return this.spawn(root, snapshot, args.roleId, args.task, exec.signal);
      }
    }));
  }
  async spawn(root, snapshot, roleId, task, signal) {
    const index = snapshot.team.roles.findIndex((role2) => role2.id === roleId && role2.kind !== "commander");
    const role = snapshot.team.roles[index];
    if (role === void 0) throw new Error("Choose a configured teammate role");
    if (!task.trim()) throw new Error("Provide a task brief");
    const suffix = snapshot.generation === void 0 ? "" : `-${snapshot.generation.slice(-10)}`;
    const prefix = `${role.kind}-${(index + 1).toString(36)}${suffix}`;
    return this.seats.start(root.id, prefix, role.maxInstances, {
      readNames: async () => {
        signal.throwIfAborted();
        if (!this.ctx.agentTeams.isEnabled(root)) throw new Error("Enable the native Team mode on this conversation");
        const entries = await this.ctx.subagents.listDescendants(root.id, signal);
        return entries.flatMap((entry) => entry.kind === "child" && entry.parentId === root.id && "name" in entry && entry.name !== void 0 ? [entry.name] : []);
      },
      start: async (name) => {
        const chosen = await this.pickModel(role, signal);
        const agentOptions = selectionOf(chosen);
        const childId = randomUUID();
        await this.store.bindMember(childId, root.id, role.id, snapshot.generation, chosen);
        signal.throwIfAborted();
        const maxDepth = Math.min(1, this.ctx.subagents.resolveMaxDepth(void 0) ?? 1);
        const started = await this.ctx.subagents.startActivation({
          provider: "spawn",
          parent: root,
          label: role.name,
          delivery: "parent",
          name,
          childId,
          agentPreset: TEAM_PRESET,
          agentOptions,
          signal,
          maxDepth,
          prompt: [{ type: "text", text: task }]
        });
        const memberName = started.name ?? name;
        this.live.noteSpawn(root.id, childId, memberName, role, task);
        return { name: memberName };
      }
    });
  }
  /** First model of the role's ordered list whose route resolves; later entries are fallbacks. */
  async pickModel(role, signal) {
    for (const model of role.models) {
      try {
        await this.ctx.llm.resolveCallConfig(selectionOf(model), signal);
        return model;
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
    throw new Error(role.models.length === 0 ? `Select at least one model for \u201C${role.name}\u201D` : `No configured model is available for \u201C${role.name}\u201D`);
  }
};
function defaultModel(agent) {
  const { provider, model, reasoningEffort } = agent.options;
  return provider === void 0 || model === void 0 ? void 0 : { provider, model, reasoningEffort };
}
function selectionOf(model) {
  return model.reasoningEffort === void 0 ? { provider: model.provider, model: model.model } : { provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort };
}
function listAgentToolNames(toolsService, agent) {
  if (!toolsService) return [];
  let list;
  try {
    if (typeof toolsService.getAll === "function") {
      list = toolsService.getAll(agent);
    } else if (typeof toolsService.definitions === "function") {
      list = toolsService.definitions(agent);
    }
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const names = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of list) {
    const name = typeof item === "string" ? item : item?.name;
    if (typeof name !== "string" || !name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}
function promptFor(snapshot, role) {
  const identity = `Managed DSH team ${JSON.stringify(snapshot.team.name)}. Your configured role is ${JSON.stringify(role.name)} (${role.kind}).`;
  const rolePrompt2 = snapshot.prompts[role.id] ?? (role.kind === "commander" ? defaultPrompt("commander") : "");
  if (role.kind !== "commander") {
    return [identity, 'Coordinate via the native task board and report to the Commander using send_message with agent "lead".', rolePrompt2].filter(Boolean).join("\n\n");
  }
  const roster = snapshot.team.roles.filter((item) => item.kind !== "commander").map(({ id: id2, name, kind, description, maxInstances }) => ({ id: id2, name, kind, description, maxInstances }));
  return [
    identity,
    "Coordinate only. Use team_spawn with a configured role ID and a concrete task brief. Use list_agents and send_message to reuse the members below.",
    snapshot.generation === void 0 ? "" : `Current teammate names contain -${snapshot.generation.slice(-10)}-. Treat older members as conversation history.`,
    JSON.stringify(roster, null, 2),
    rolePrompt2
  ].filter(Boolean).join("\n\n");
}

// src/host/store.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
import { z as z2 } from "zod";
var snapshotSchema = z2.strictObject({
  team: teamConfigSchema,
  prompts: z2.record(z2.string(), z2.string()),
  generation: z2.string().optional(),
  /** First session seq of this assignment; older events belong to a previous team. */
  startSeq: z2.number().optional(),
  nativeModel: z2.strictObject({
    provider: z2.string(),
    model: z2.string(),
    reasoningEffort: z2.string().optional()
  }).optional()
});
var memberSchema = z2.strictObject({
  rootId: z2.string(),
  roleId: z2.string(),
  generation: z2.string().optional(),
  /** The model picked from the role's priority list when this member started. */
  model: roleModelSchema.optional()
});
var teamSpec = defineDomain({
  name: "agent_team_config",
  version: 1,
  tables: {
    teams: domainTable(teamConfigSchema),
    snapshots: domainTable(snapshotSchema),
    bindings: domainTable(memberSchema)
  }
});
function normalizeSnapshot(snapshot) {
  if (snapshot === void 0) return void 0;
  return { ...snapshot, team: normalizeTeam(snapshot.team) };
}
var TeamStore = class _TeamStore {
  constructor(domain) {
    this.domain = domain;
  }
  templateWrites = Promise.resolve();
  /** rootId → memberId → binding, so the graph's poll does not rescan every binding. */
  memberIndex;
  static async open(ctx) {
    return new _TeamStore(await ctx.storageDomain.open(teamSpec));
  }
  close() {
    this.memberIndex = void 0;
    return this.domain.close();
  }
  list() {
    return Array.from(this.domain.table("teams").entries(), ([, team]) => normalizeTeam(team));
  }
  listForSession(rootId) {
    const snapshot = this.rootSnapshot(rootId);
    const active = snapshot === void 0 ? null : {
      id: snapshot.team.id,
      revision: snapshot.team.revision,
      name: snapshot.team.name,
      assignment: snapshot.generation ?? initialKey(rootId)
    };
    return { active, templates: this.list() };
  }
  async save(input) {
    const draft = teamDraftSchema.parse(input);
    const teams = this.domain.table("teams");
    return this.writeTemplate(async () => {
      if (draft.id === null) {
        const team = { ...draft, id: `team-${randomUUID2()}`, revision: 1 };
        await teams.put(team.id, team);
        return team;
      }
      return teams.update(draft.id, (current) => {
        assertRevision(current, draft.revision);
        return { ...draft, id: current.id, revision: current.revision + 1 };
      });
    });
  }
  remove(id2, revision) {
    return this.writeTemplate(() => {
      this.getTeam(id2, revision);
      return this.domain.table("teams").delete(id2);
    });
  }
  writeTemplate(write) {
    const pending = this.templateWrites.then(write);
    this.templateWrites = pending.catch(() => void 0);
    return pending;
  }
  getTeam(id2, revision) {
    const stored = this.domain.table("teams").get(id2);
    if (stored === void 0) throw new Error("Team configuration is unavailable");
    assertRevision(stored, revision);
    return normalizeTeam(stored);
  }
  createSnapshot(team, nativeModel, startSeq) {
    const snapshot = teamForLaunch(team);
    const prompts2 = Object.fromEntries(snapshot.roles.map((role) => [role.id, rolePrompt(role)]));
    const generation = `assignment-${randomUUID2()}`;
    return { team: snapshot, prompts: prompts2, generation, startSeq, nativeModel };
  }
  rootSnapshot(rootId) {
    return normalizeSnapshot(this.domain.table("snapshots").get(rootId));
  }
  async setRoot(rootId, next) {
    const snapshots = this.domain.table("snapshots");
    const previous = snapshots.get(rootId);
    if (previous !== void 0 && previous.generation === void 0 && snapshots.get(initialKey(rootId)) === void 0) {
      await snapshots.put(initialKey(rootId), previous);
    }
    if (next === void 0) {
      await snapshots.delete(rootId);
    } else {
      if (next.generation !== void 0 && snapshots.get(next.generation) === void 0) {
        await snapshots.put(next.generation, next);
      }
      await snapshots.put(rootId, next);
    }
  }
  async bindMember(childId, rootId, roleId, generation, model) {
    await this.domain.table("bindings").put(childId, { rootId, roleId, generation, model });
    const index = this.memberIndexNow();
    const members = index.get(rootId) ?? /* @__PURE__ */ new Map();
    members.set(childId, { roleId, generation });
    index.set(rootId, members);
  }
  /** Member bindings of one root, used to seed the live graph without scanning agents. */
  membersOf(rootId) {
    const index = this.memberIndexNow();
    const members = index.get(rootId);
    if (members === void 0) return [];
    return Array.from(members, ([id2, member]) => ({ id: id2, roleId: member.roleId, generation: member.generation }));
  }
  memberIndexNow() {
    if (this.memberIndex !== void 0) return this.memberIndex;
    const index = /* @__PURE__ */ new Map();
    for (const [id2, member] of this.domain.table("bindings").entries()) {
      const root = index.get(member.rootId) ?? /* @__PURE__ */ new Map();
      root.set(id2, { roleId: member.roleId, generation: member.generation });
      index.set(member.rootId, root);
    }
    this.memberIndex = index;
    return index;
  }
  /** Root session that owns a member binding, for live event routing. */
  rootIdOf(sessionId) {
    return this.domain.table("bindings").get(sessionId)?.rootId;
  }
  isCurrentMember(childId, rootId, generation) {
    const member = this.domain.table("bindings").get(childId);
    return member?.rootId === rootId && member.generation === generation;
  }
  binding(sessionId) {
    const snapshot = this.domain.table("snapshots").get(sessionId);
    if (snapshot !== void 0) {
      return { rootId: sessionId, snapshot, role: COMMANDER_ROLE };
    }
    const member = this.domain.table("bindings").get(sessionId);
    if (member === void 0) return void 0;
    const snapshots = this.domain.table("snapshots");
    const stored = member.generation === void 0 ? snapshots.get(initialKey(member.rootId)) ?? snapshots.get(member.rootId) : snapshots.get(member.generation);
    const saved = normalizeSnapshot(stored);
    const role = saved?.team.roles.find((role2) => role2.id === member.roleId);
    if (saved === void 0 || role === void 0) throw new Error("Missing configuration for the saved team member");
    return { rootId: member.rootId, snapshot: saved, role, model: member.model };
  }
};
function initialKey(rootId) {
  return `initial-${rootId}`;
}
function assertRevision(current, revision) {
  if (current.revision !== revision) throw new Error("This team was updated. Refresh the team before trying again.");
}

// src/remote.ts
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { ZodError } from "zod";
var _graph_dec, _switchTeam_dec, _launch_dec, _skills_dec, _deleteTemplate_dec, _save_dec, _listForSession_dec, _list_dec, _a, _init;
var TeamConfigRemote = class extends (_a = TypertRemoteService, _list_dec = [Remote], _listForSession_dec = [Remote], _save_dec = [Remote], _deleteTemplate_dec = [Remote], _skills_dec = [Remote], _launch_dec = [Remote], _switchTeam_dec = [Remote], _graph_dec = [Remote], _a) {
  constructor(ctx, operations) {
    super(ctx, "teamConfig");
    this.operations = operations;
    __runInitializers(_init, 5, this);
  }
  list() {
    return this.operations.list();
  }
  listForSession(rootSessionId) {
    return this.operations.listForSession(rootSessionId);
  }
  save(draft) {
    return this.checked(() => this.operations.save(draft));
  }
  deleteTemplate(teamId, revision) {
    return this.checked(() => this.operations.remove(teamId, revision));
  }
  skills(workspaceId, signal) {
    return this.checked(() => this.operations.skills(workspaceId, signal));
  }
  launch(teamId, revision, workspaceId, signal) {
    return this.checked(() => this.operations.launch(teamId, revision, workspaceId, signal));
  }
  switchTeam(sessionId, assignment, choice, signal) {
    return this.checked(() => this.operations.switchTeam(sessionId, assignment, choice, signal));
  }
  graph(rootSessionId) {
    return this.checked(async () => this.operations.graph(rootSessionId));
  }
  async checked(operation) {
    try {
      return await operation();
    } catch (error) {
      const reason = error instanceof ZodError ? error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n") : error instanceof Error ? error.message : "The team operation failed";
      throw new RemoteError("agent-team-config/rejected", reason, { reason });
    }
  }
};
_init = __decoratorStart(_a);
__decorateElement(_init, 1, "list", _list_dec, TeamConfigRemote);
__decorateElement(_init, 1, "listForSession", _listForSession_dec, TeamConfigRemote);
__decorateElement(_init, 1, "save", _save_dec, TeamConfigRemote);
__decorateElement(_init, 1, "deleteTemplate", _deleteTemplate_dec, TeamConfigRemote);
__decorateElement(_init, 1, "skills", _skills_dec, TeamConfigRemote);
__decorateElement(_init, 1, "launch", _launch_dec, TeamConfigRemote);
__decorateElement(_init, 1, "switchTeam", _switchTeam_dec, TeamConfigRemote);
__decorateElement(_init, 1, "graph", _graph_dec, TeamConfigRemote);
__decoratorMetadata(_init, TeamConfigRemote);

// src/index.ts
var AgentTeamConfig = class extends TeamConfigRemote {
  static inject = [
    "agents",
    "agentPresets",
    "agentTeams",
    "llm",
    "sessionController",
    "skills",
    "sessions",
    "storageDomain",
    "subagents",
    "systemPrompt",
    "tools",
    "typert",
    "workspaceRegistry"
  ];
  store;
  live;
  runtime;
  constructor(ctx) {
    super(ctx, {
      list: () => this.store.list(),
      listForSession: (rootSessionId) => this.store.listForSession(rootSessionId),
      save: (draft) => this.store.save(draft),
      remove: (id2, revision) => this.store.remove(id2, revision),
      skills: (workspaceId, signal) => this.listSkills(workspaceId, signal),
      launch: (teamId, revision, workspaceId, signal) => this.runtime.launch(
        this.store.getTeam(teamId, revision),
        workspaceId,
        signal
      ),
      switchTeam: (rootSessionId, assignment, choice, signal) => this.runtime.switchTeam(
        rootSessionId,
        assignment,
        choice,
        signal
      ),
      graph: (rootSessionId) => this.live.graph(rootSessionId)
    });
  }
  async [Service.init]() {
    this.store = await TeamStore.open(this.ctx);
    this.live = new LiveTeam(this.ctx, this.store);
    this.runtime = new TeamRuntime(this.ctx, this.store, this.live);
    this.ctx.effect(() => async () => {
      this.runtime.close();
      this.live.close();
      await this.store.close();
    }, "agent-team-config: persistence and role scopes");
    this.ctx.effect(() => [
      this.ctx.on("session/event", (session, event) => {
        this.live.onSessionEvent(session, event);
      }),
      this.ctx.on("session/disposed", (session) => {
        this.live.forgetSession(session.id);
      })
    ], "agent-team-config: live team graph");
    this.ctx.on("agent/created", async ({ agent, source, signal }) => {
      await this.runtime.attach(agent, source === "startup", signal);
    });
    this.ctx.on("agent/disposed", ({ agent }) => {
      this.runtime.detach(agent);
      this.live.forget(agent);
    });
    this.ctx.on("subagent/start", ({ runId, parentSessionId }) => {
      this.runtime.trackRun(runId, parentSessionId);
    });
    this.ctx.on("subagent/end", ({ runId }) => {
      this.runtime.finishRun(runId);
    });
    await Promise.all(this.ctx.agents.list().map((agent) => this.runtime.attach(agent, false)));
  }
  /** Native scoped catalog; an unbound template looks up skills without a project directory. */
  async listSkills(workspaceId, signal) {
    var _stack = [];
    try {
      const workspace = workspaceId === null ? void 0 : this.ctx.workspaceRegistry.get(workspaceId);
      if (workspaceId !== null && workspace === void 0) throw new Error("The workspace is unavailable");
      const scope = __using(_stack, await this.ctx.agentPresets.acquireScope(TEAM_PRESET), true);
      const list = await this.ctx.skills.list({ cwd: workspace?.path, scope: scope.key, signal });
      return list.filter((skill) => skill.invocation.modelInvocable).map(({ name, description }) => ({ name, description }));
    } catch (_) {
      var _error = _, _hasError = true;
    } finally {
      var _promise = __callDispose(_stack, _error, _hasError);
      _promise && await _promise;
    }
  }
};
export {
  AgentTeamConfig as default
};
