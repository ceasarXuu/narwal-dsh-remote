window.__ModuleLoader__.load({
  id: "@ceasarxuu/dsh-agent-team",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/client/index.ts
var index_exports = {};
__export(index_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(index_exports);

// lib/typert.remote-client.js
var import_zod = require("zod");

// ../../../../../node_modules/.pnpm/@deepseek-ai+dsh-typert-protocol@0.2.2-rc.5_@deepseek-ai+cordis@4.1.0/node_modules/@deepseek-ai/dsh-typert-protocol/lib/types/remote-info.js
function createTypertRemoteInfo(spec, zod) {
  return new RemoteInfo(spec, zod);
}
var RemoteInfo = class {
  spec;
  zod;
  index;
  constructor(spec, zod) {
    this.spec = spec;
    this.zod = zod;
  }
  get package() {
    return this.spec.package;
  }
  get descriptors() {
    return this.resolve().descriptors;
  }
  get methods() {
    return this.resolve().methods;
  }
  resolve() {
    if (this.index !== void 0)
      return this.index;
    const zod = this.zod;
    const descriptors = [];
    const methods = /* @__PURE__ */ Object.create(null);
    for (const [endpoint, definition] of Object.entries(this.spec.methods)) {
      const separator = endpoint.indexOf("/");
      const namespace = endpoint.slice(0, separator);
      const method = endpoint.slice(separator + 1);
      const parameters = definition.parameters.map((parameter) => ({ ...parameter, wire: parameter.wire ?? parameter.name }));
      const descriptor = {
        ...definition,
        id: `${this.spec.package}#${endpoint}`,
        namespace,
        method,
        parameters,
        result: definition.result.description === void 0 ? definition.result : new ResultValue(definition.result)
      };
      if (definition.invocation.kind === "direct") {
        const inputs = [];
        const direct = Object.assign(descriptor, {
          input(options) {
            const strict = options?.strict === true;
            return inputs[strict ? 1 : 0] ??= new NamedInput(parameters, strict, zod);
          },
          invoke(remote, input, signal) {
            const named = input;
            const values = parameters.map((parameter) => named[parameter.wire]);
            if (definition.cancellation !== void 0)
              values.push(signal);
            const receiver = Reflect.get(remote, namespace);
            const call = Reflect.get(receiver, method);
            return call.apply(receiver, values);
          }
        });
        methods[endpoint] = direct;
      }
      descriptors.push(descriptor);
    }
    return this.index = { descriptors, methods };
  }
};
function optional(parameter) {
  return parameter.source === "json" && parameter.acceptsUndefined === true;
}
var NamedInput = class {
  parameters;
  strict;
  zod;
  schema;
  projection;
  constructor(parameters, strict, zod) {
    this.parameters = parameters;
    this.strict = strict;
    this.zod = zod;
  }
  codec(parameter) {
    return this.strict ? parameter.strictCodec : parameter.codec;
  }
  create = () => this.schema ??= this.zod.strictObject(Object.fromEntries(this.parameters.map((parameter) => {
    const value2 = this.codec(parameter).create();
    return [parameter.wire, optional(parameter) ? value2.optional() : value2.nonoptional()];
  })));
  get jsonSchema() {
    return this.project().jsonSchema;
  }
  get jsonSchemaError() {
    return this.project().jsonSchemaError;
  }
  project() {
    if (this.projection !== void 0)
      return this.projection;
    const unavailable = this.parameters.find((parameter) => this.codec(parameter).jsonSchema === void 0);
    if (unavailable !== void 0) {
      return this.projection = { jsonSchemaError: this.codec(unavailable).jsonSchemaError ?? `No JSON Schema for parameter ${unavailable.wire}` };
    }
    return this.projection = {
      jsonSchema: {
        type: "object",
        properties: Object.fromEntries(this.parameters.map((parameter) => [parameter.wire, {
          ...this.codec(parameter).jsonSchema,
          ...parameter.description === void 0 ? {} : { description: parameter.description }
        }])),
        required: this.parameters.filter((parameter) => !optional(parameter)).map((parameter) => parameter.wire),
        additionalProperties: false
      }
    };
  }
};
var ResultValue = class {
  spec;
  projection;
  constructor(spec) {
    this.spec = spec;
  }
  get mode() {
    return this.spec.mode;
  }
  get typeSymbol() {
    return this.spec.typeSymbol;
  }
  get create() {
    return this.spec.create;
  }
  get decode() {
    return this.spec.decode;
  }
  get encode() {
    return this.spec.encode;
  }
  get description() {
    return this.spec.description;
  }
  get jsonSchemaError() {
    return this.spec.jsonSchemaError;
  }
  get jsonSchema() {
    if (this.projection === void 0) {
      const schema = this.spec.jsonSchema;
      this.projection = { value: schema === void 0 ? void 0 : { ...schema, description: this.spec.description } };
    }
    return this.projection.value;
  }
};

// lib/typert.remote-client.js
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_0$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_0$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_0$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_1$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_1$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_1$schema$value ??= import_zod.z.number();
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_result$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_result$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_result$schema$value ??= import_zod.z.boolean();
var _ceasarxuu_dsh_agent_team_teamConfig_graph_parameter_0$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_graph_parameter_0$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_graph_parameter_0$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_graph_result$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_graph_result$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_graph_result$schema$value ??= import_zod.z.object({
  "active": import_zod.z.boolean().describe("False when the conversation has no saved team assignment."),
  "teamName": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
  "generation": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
  "nodes": import_zod.z.array(import_zod.z.object({
    "id": import_zod.z.string(),
    "name": import_zod.z.string().describe("Agent name inside the subagent tree; the Commander root is `lead`."),
    "roleName": import_zod.z.string(),
    "kind": import_zod.z.union([import_zod.z.literal("commander"), import_zod.z.literal("worker"), import_zod.z.literal("reviewer"), import_zod.z.literal("custom"), import_zod.z.literal("teammate")]).describe("Configured role kind, or `teammate` for a native Agent Teams subagent."),
    "running": import_zod.z.boolean().describe("True while the agent is producing output."),
    "summary": import_zod.z.string().describe("Latest assistant output snippet, empty before the first message.")
  })),
  "edges": import_zod.z.array(import_zod.z.object({
    "id": import_zod.z.string(),
    "from": import_zod.z.string(),
    "to": import_zod.z.string(),
    "message": import_zod.z.string(),
    "time": import_zod.z.number(),
    "count": import_zod.z.number().describe("How many messages travelled this direction in the current assignment.")
  }))
});
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_0$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_0$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_0$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_1$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_1$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_1$schema$value ??= import_zod.z.number();
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_2$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_2$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_2$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_launch_result$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_launch_result$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_launch_result$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_list_result$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_list_result$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_list_result$schema$value ??= import_zod.z.array(import_zod.z.object({
  "id": import_zod.z.string(),
  "revision": import_zod.z.number(),
  "name": import_zod.z.string(),
  "roles": import_zod.z.array(import_zod.z.object({
    "id": import_zod.z.string(),
    "kind": import_zod.z.union([import_zod.z.literal("commander"), import_zod.z.literal("worker"), import_zod.z.literal("reviewer"), import_zod.z.literal("custom")]),
    "name": import_zod.z.string(),
    "description": import_zod.z.string(),
    "models": import_zod.z.array(import_zod.z.object({
      "provider": import_zod.z.string(),
      "model": import_zod.z.string(),
      "reasoningEffort": import_zod.z.union([import_zod.z.undefined(), import_zod.z.string()]).optional().describe("Adapter-owned reasoning effort id; omitted means the model default.")
    })).describe("Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization."),
    "maxInstances": import_zod.z.number(),
    "promptOverride": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
    "preferredSkills": import_zod.z.array(import_zod.z.string())
  }))
}));
var _ceasarxuu_dsh_agent_team_teamConfig_listForSession_parameter_0$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_listForSession_parameter_0$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_listForSession_parameter_0$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_listForSession_result$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_listForSession_result$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_listForSession_result$schema$value ??= import_zod.z.object({
  "active": import_zod.z.union([import_zod.z.literal(null), import_zod.z.object({
    "id": import_zod.z.string(),
    "revision": import_zod.z.number(),
    "name": import_zod.z.string(),
    "assignment": import_zod.z.string()
  })]),
  "templates": import_zod.z.array(import_zod.z.object({
    "id": import_zod.z.string(),
    "revision": import_zod.z.number(),
    "name": import_zod.z.string(),
    "roles": import_zod.z.array(import_zod.z.object({
      "id": import_zod.z.string(),
      "kind": import_zod.z.union([import_zod.z.literal("commander"), import_zod.z.literal("worker"), import_zod.z.literal("reviewer"), import_zod.z.literal("custom")]),
      "name": import_zod.z.string(),
      "description": import_zod.z.string(),
      "models": import_zod.z.array(import_zod.z.object({
        "provider": import_zod.z.string(),
        "model": import_zod.z.string(),
        "reasoningEffort": import_zod.z.union([import_zod.z.undefined(), import_zod.z.string()]).optional().describe("Adapter-owned reasoning effort id; omitted means the model default.")
      })).describe("Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization."),
      "maxInstances": import_zod.z.number(),
      "promptOverride": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
      "preferredSkills": import_zod.z.array(import_zod.z.string())
    }))
  }))
});
var _ceasarxuu_dsh_agent_team_teamConfig_save_parameter_0$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_save_parameter_0$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_save_parameter_0$schema$value ??= import_zod.z.object({
  "id": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
  "revision": import_zod.z.number(),
  "name": import_zod.z.string(),
  "roles": import_zod.z.array(import_zod.z.object({
    "id": import_zod.z.string(),
    "kind": import_zod.z.union([import_zod.z.literal("commander"), import_zod.z.literal("worker"), import_zod.z.literal("reviewer"), import_zod.z.literal("custom")]),
    "name": import_zod.z.string(),
    "description": import_zod.z.string(),
    "models": import_zod.z.array(import_zod.z.object({
      "provider": import_zod.z.string(),
      "model": import_zod.z.string(),
      "reasoningEffort": import_zod.z.union([import_zod.z.undefined(), import_zod.z.string()]).optional().describe("Adapter-owned reasoning effort id; omitted means the model default.")
    })).describe("Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization."),
    "maxInstances": import_zod.z.number(),
    "promptOverride": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
    "preferredSkills": import_zod.z.array(import_zod.z.string())
  }))
});
var _ceasarxuu_dsh_agent_team_teamConfig_save_result$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_save_result$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_save_result$schema$value ??= import_zod.z.object({
  "id": import_zod.z.string(),
  "revision": import_zod.z.number(),
  "name": import_zod.z.string(),
  "roles": import_zod.z.array(import_zod.z.object({
    "id": import_zod.z.string(),
    "kind": import_zod.z.union([import_zod.z.literal("commander"), import_zod.z.literal("worker"), import_zod.z.literal("reviewer"), import_zod.z.literal("custom")]),
    "name": import_zod.z.string(),
    "description": import_zod.z.string(),
    "models": import_zod.z.array(import_zod.z.object({
      "provider": import_zod.z.string(),
      "model": import_zod.z.string(),
      "reasoningEffort": import_zod.z.union([import_zod.z.undefined(), import_zod.z.string()]).optional().describe("Adapter-owned reasoning effort id; omitted means the model default.")
    })).describe("Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization."),
    "maxInstances": import_zod.z.number(),
    "promptOverride": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
    "preferredSkills": import_zod.z.array(import_zod.z.string())
  }))
});
var _ceasarxuu_dsh_agent_team_teamConfig_skills_parameter_0$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_skills_parameter_0$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_skills_parameter_0$schema$value ??= import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]);
var _ceasarxuu_dsh_agent_team_teamConfig_skills_result$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_skills_result$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_skills_result$schema$value ??= import_zod.z.array(import_zod.z.object({
  "name": import_zod.z.string(),
  "description": import_zod.z.string()
}));
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_0$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_0$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_0$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_1$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_1$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_1$schema$value ??= import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]);
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_2$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_2$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_2$schema$value ??= import_zod.z.union([import_zod.z.literal(null), import_zod.z.object({
  "id": import_zod.z.string(),
  "revision": import_zod.z.number()
})]);
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_result$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_result$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_result$schema$value ??= import_zod.z.object({
  "active": import_zod.z.union([import_zod.z.literal(null), import_zod.z.object({
    "id": import_zod.z.string(),
    "revision": import_zod.z.number(),
    "name": import_zod.z.string(),
    "assignment": import_zod.z.string()
  })]),
  "templates": import_zod.z.array(import_zod.z.object({
    "id": import_zod.z.string(),
    "revision": import_zod.z.number(),
    "name": import_zod.z.string(),
    "roles": import_zod.z.array(import_zod.z.object({
      "id": import_zod.z.string(),
      "kind": import_zod.z.union([import_zod.z.literal("commander"), import_zod.z.literal("worker"), import_zod.z.literal("reviewer"), import_zod.z.literal("custom")]),
      "name": import_zod.z.string(),
      "description": import_zod.z.string(),
      "models": import_zod.z.array(import_zod.z.object({
        "provider": import_zod.z.string(),
        "model": import_zod.z.string(),
        "reasoningEffort": import_zod.z.union([import_zod.z.undefined(), import_zod.z.string()]).optional().describe("Adapter-owned reasoning effort id; omitted means the model default.")
      })).describe("Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization."),
      "maxInstances": import_zod.z.number(),
      "promptOverride": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
      "preferredSkills": import_zod.z.array(import_zod.z.string())
    }))
  }))
});
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_0_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_0_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_0_strict$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_1_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_1_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_1_strict$schema$value ??= import_zod.z.number();
var _ceasarxuu_dsh_agent_team_teamConfig_graph_parameter_0_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_graph_parameter_0_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_graph_parameter_0_strict$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_0_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_0_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_0_strict$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_1_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_1_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_1_strict$schema$value ??= import_zod.z.number();
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_2_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_2_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_2_strict$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_listForSession_parameter_0_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_listForSession_parameter_0_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_listForSession_parameter_0_strict$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_save_parameter_0_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_save_parameter_0_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_save_parameter_0_strict$schema$value ??= import_zod.z.strictObject({
  "id": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
  "revision": import_zod.z.number(),
  "name": import_zod.z.string(),
  "roles": import_zod.z.array(import_zod.z.strictObject({
    "id": import_zod.z.string(),
    "kind": import_zod.z.union([import_zod.z.literal("commander"), import_zod.z.literal("worker"), import_zod.z.literal("reviewer"), import_zod.z.literal("custom")]),
    "name": import_zod.z.string(),
    "description": import_zod.z.string(),
    "models": import_zod.z.array(import_zod.z.strictObject({
      "provider": import_zod.z.string(),
      "model": import_zod.z.string(),
      "reasoningEffort": import_zod.z.union([import_zod.z.undefined(), import_zod.z.string()]).optional().describe("Adapter-owned reasoning effort id; omitted means the model default.")
    })).describe("Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization."),
    "maxInstances": import_zod.z.number(),
    "promptOverride": import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]),
    "preferredSkills": import_zod.z.array(import_zod.z.string())
  }))
});
var _ceasarxuu_dsh_agent_team_teamConfig_skills_parameter_0_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_skills_parameter_0_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_skills_parameter_0_strict$schema$value ??= import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]);
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_0_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_0_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_0_strict$schema$value ??= import_zod.z.string();
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_1_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_1_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_1_strict$schema$value ??= import_zod.z.union([import_zod.z.literal(null), import_zod.z.string()]);
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_2_strict$schema$value;
var _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_2_strict$schema = () => _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_2_strict$schema$value ??= import_zod.z.union([import_zod.z.literal(null), import_zod.z.strictObject({
  "id": import_zod.z.string(),
  "revision": import_zod.z.number()
})]);
var TYPERT_REMOTE = createTypertRemoteInfo({
  package: "@ceasarxuu/dsh-agent-team",
  methods: {
    "teamConfig/deleteTemplate": {
      service: "teamConfig",
      invocation: { kind: "direct" },
      parameters: [
        {
          name: "teamId",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/deleteTemplate:teamId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_0$schema,
            jsonSchema: { "type": "string" }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/deleteTemplate:teamId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_0_strict$schema,
            jsonSchema: { "type": "string" }
          }
        },
        {
          name: "revision",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/deleteTemplate:revision",
            create: _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_1$schema,
            jsonSchema: { "type": "number" }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/deleteTemplate:revision",
            create: _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_parameter_1_strict$schema,
            jsonSchema: { "type": "number" }
          }
        }
      ],
      result: {
        mode: "strict",
        typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/deleteTemplate:result",
        create: _ceasarxuu_dsh_agent_team_teamConfig_deleteTemplate_result$schema,
        jsonSchema: { "type": "boolean" }
      },
      sourceLocation: { "file": "packages/@ceasarxuu/dsh-agent-team/src/remote.ts", "line": 44, "column": 3 }
    },
    "teamConfig/graph": {
      service: "teamConfig",
      invocation: { kind: "direct" },
      parameters: [
        {
          name: "rootSessionId",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/graph:rootSessionId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_graph_parameter_0$schema,
            jsonSchema: { "type": "string" }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/graph:rootSessionId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_graph_parameter_0_strict$schema,
            jsonSchema: { "type": "string" }
          }
        }
      ],
      result: {
        mode: "strict",
        typeSymbol: "@ceasarxuu/dsh-agent-team/types#TeamGraph",
        create: _ceasarxuu_dsh_agent_team_teamConfig_graph_result$schema,
        jsonSchema: { "type": "object", "properties": { "active": { "type": "boolean", "description": "False when the conversation has no saved team assignment." }, "teamName": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "generation": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "nodes": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "name": { "type": "string", "description": "Agent name inside the subagent tree; the Commander root is `lead`." }, "roleName": { "type": "string" }, "kind": { "type": "string", "enum": ["commander", "worker", "reviewer", "custom", "teammate"], "description": "Configured role kind, or `teammate` for a native Agent Teams subagent." }, "running": { "type": "boolean", "description": "True while the agent is producing output." }, "summary": { "type": "string", "description": "Latest assistant output snippet, empty before the first message." } }, "required": ["id", "name", "roleName", "kind", "running", "summary"], "additionalProperties": true } }, "edges": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "from": { "type": "string" }, "to": { "type": "string" }, "message": { "type": "string" }, "time": { "type": "number" }, "count": { "type": "number", "description": "How many messages travelled this direction in the current assignment." } }, "required": ["id", "from", "to", "message", "time", "count"], "additionalProperties": true } } }, "required": ["active", "teamName", "generation", "nodes", "edges"], "additionalProperties": true }
      },
      sourceLocation: { "file": "packages/@ceasarxuu/dsh-agent-team/src/remote.ts", "line": 64, "column": 3 }
    },
    "teamConfig/launch": {
      service: "teamConfig",
      invocation: { kind: "direct" },
      parameters: [
        {
          name: "teamId",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/launch:teamId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_0$schema,
            jsonSchema: { "type": "string" }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/launch:teamId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_0_strict$schema,
            jsonSchema: { "type": "string" }
          }
        },
        {
          name: "revision",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/launch:revision",
            create: _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_1$schema,
            jsonSchema: { "type": "number" }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/launch:revision",
            create: _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_1_strict$schema,
            jsonSchema: { "type": "number" }
          }
        },
        {
          name: "workspaceId",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/launch:workspaceId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_2$schema,
            jsonSchema: { "type": "string" }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/launch:workspaceId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_launch_parameter_2_strict$schema,
            jsonSchema: { "type": "string" }
          }
        }
      ],
      cancellation: { parameter: "signal" },
      result: {
        mode: "strict",
        typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/launch:result",
        create: _ceasarxuu_dsh_agent_team_teamConfig_launch_result$schema,
        jsonSchema: { "type": "string" }
      },
      sourceLocation: { "file": "packages/@ceasarxuu/dsh-agent-team/src/remote.ts", "line": 54, "column": 3 }
    },
    "teamConfig/list": {
      service: "teamConfig",
      invocation: { kind: "direct" },
      parameters: [],
      result: {
        mode: "strict",
        typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/list:result",
        create: _ceasarxuu_dsh_agent_team_teamConfig_list_result$schema,
        jsonSchema: { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "revision": { "type": "number" }, "name": { "type": "string" }, "roles": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "kind": { "type": "string", "enum": ["commander", "worker", "reviewer", "custom"] }, "name": { "type": "string" }, "description": { "type": "string" }, "models": { "type": "array", "items": { "type": "object", "properties": { "provider": { "type": "string" }, "model": { "type": "string" }, "reasoningEffort": { "type": "string", "description": "Adapter-owned reasoning effort id; omitted means the model default." } }, "required": ["provider", "model"], "additionalProperties": true }, "description": "Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization." }, "maxInstances": { "type": "number" }, "promptOverride": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "preferredSkills": { "type": "array", "items": { "type": "string" } } }, "required": ["id", "kind", "name", "description", "models", "maxInstances", "promptOverride", "preferredSkills"], "additionalProperties": true } } }, "required": ["id", "revision", "name", "roles"], "additionalProperties": true } }
      },
      sourceLocation: { "file": "packages/@ceasarxuu/dsh-agent-team/src/remote.ts", "line": 29, "column": 3 }
    },
    "teamConfig/listForSession": {
      service: "teamConfig",
      invocation: { kind: "direct" },
      parameters: [
        {
          name: "rootSessionId",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/listForSession:rootSessionId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_listForSession_parameter_0$schema,
            jsonSchema: { "type": "string" }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/listForSession:rootSessionId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_listForSession_parameter_0_strict$schema,
            jsonSchema: { "type": "string" }
          }
        }
      ],
      result: {
        mode: "strict",
        typeSymbol: "@ceasarxuu/dsh-agent-team/types#SessionTeams",
        create: _ceasarxuu_dsh_agent_team_teamConfig_listForSession_result$schema,
        jsonSchema: { "type": "object", "properties": { "active": { "oneOf": [{ "type": "null", "const": null }, { "type": "object", "properties": { "id": { "type": "string" }, "revision": { "type": "number" }, "name": { "type": "string" }, "assignment": { "type": "string" } }, "required": ["id", "revision", "name", "assignment"], "additionalProperties": true }] }, "templates": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "revision": { "type": "number" }, "name": { "type": "string" }, "roles": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "kind": { "type": "string", "enum": ["commander", "worker", "reviewer", "custom"] }, "name": { "type": "string" }, "description": { "type": "string" }, "models": { "type": "array", "items": { "type": "object", "properties": { "provider": { "type": "string" }, "model": { "type": "string" }, "reasoningEffort": { "type": "string", "description": "Adapter-owned reasoning effort id; omitted means the model default." } }, "required": ["provider", "model"], "additionalProperties": true }, "description": "Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization." }, "maxInstances": { "type": "number" }, "promptOverride": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "preferredSkills": { "type": "array", "items": { "type": "string" } } }, "required": ["id", "kind", "name", "description", "models", "maxInstances", "promptOverride", "preferredSkills"], "additionalProperties": true } } }, "required": ["id", "revision", "name", "roles"], "additionalProperties": true } } }, "required": ["active", "templates"], "additionalProperties": true }
      },
      sourceLocation: { "file": "packages/@ceasarxuu/dsh-agent-team/src/remote.ts", "line": 34, "column": 3 }
    },
    "teamConfig/save": {
      service: "teamConfig",
      invocation: { kind: "direct" },
      parameters: [
        {
          name: "draft",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team/types#TeamDraft",
            create: _ceasarxuu_dsh_agent_team_teamConfig_save_parameter_0$schema,
            jsonSchema: { "type": "object", "properties": { "id": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "revision": { "type": "number" }, "name": { "type": "string" }, "roles": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "kind": { "type": "string", "enum": ["commander", "worker", "reviewer", "custom"] }, "name": { "type": "string" }, "description": { "type": "string" }, "models": { "type": "array", "items": { "type": "object", "properties": { "provider": { "type": "string" }, "model": { "type": "string" }, "reasoningEffort": { "type": "string", "description": "Adapter-owned reasoning effort id; omitted means the model default." } }, "required": ["provider", "model"], "additionalProperties": true }, "description": "Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization." }, "maxInstances": { "type": "number" }, "promptOverride": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "preferredSkills": { "type": "array", "items": { "type": "string" } } }, "required": ["id", "kind", "name", "description", "models", "maxInstances", "promptOverride", "preferredSkills"], "additionalProperties": true } } }, "required": ["id", "revision", "name", "roles"], "additionalProperties": true }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team/types#TeamDraft",
            create: _ceasarxuu_dsh_agent_team_teamConfig_save_parameter_0_strict$schema,
            jsonSchema: { "type": "object", "properties": { "id": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "revision": { "type": "number" }, "name": { "type": "string" }, "roles": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "kind": { "type": "string", "enum": ["commander", "worker", "reviewer", "custom"] }, "name": { "type": "string" }, "description": { "type": "string" }, "models": { "type": "array", "items": { "type": "object", "properties": { "provider": { "type": "string" }, "model": { "type": "string" }, "reasoningEffort": { "type": "string", "description": "Adapter-owned reasoning effort id; omitted means the model default." } }, "required": ["provider", "model"], "additionalProperties": false }, "description": "Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization." }, "maxInstances": { "type": "number" }, "promptOverride": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "preferredSkills": { "type": "array", "items": { "type": "string" } } }, "required": ["id", "kind", "name", "description", "models", "maxInstances", "promptOverride", "preferredSkills"], "additionalProperties": false } } }, "required": ["id", "revision", "name", "roles"], "additionalProperties": false }
          }
        }
      ],
      result: {
        mode: "strict",
        typeSymbol: "@ceasarxuu/dsh-agent-team/types#TeamConfig",
        create: _ceasarxuu_dsh_agent_team_teamConfig_save_result$schema,
        jsonSchema: { "type": "object", "properties": { "id": { "type": "string" }, "revision": { "type": "number" }, "name": { "type": "string" }, "roles": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "kind": { "type": "string", "enum": ["commander", "worker", "reviewer", "custom"] }, "name": { "type": "string" }, "description": { "type": "string" }, "models": { "type": "array", "items": { "type": "object", "properties": { "provider": { "type": "string" }, "model": { "type": "string" }, "reasoningEffort": { "type": "string", "description": "Adapter-owned reasoning effort id; omitted means the model default." } }, "required": ["provider", "model"], "additionalProperties": true }, "description": "Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization." }, "maxInstances": { "type": "number" }, "promptOverride": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "preferredSkills": { "type": "array", "items": { "type": "string" } } }, "required": ["id", "kind", "name", "description", "models", "maxInstances", "promptOverride", "preferredSkills"], "additionalProperties": true } } }, "required": ["id", "revision", "name", "roles"], "additionalProperties": true }
      },
      sourceLocation: { "file": "packages/@ceasarxuu/dsh-agent-team/src/remote.ts", "line": 39, "column": 3 }
    },
    "teamConfig/skills": {
      service: "teamConfig",
      invocation: { kind: "direct" },
      parameters: [
        {
          name: "workspaceId",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/skills:workspaceId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_skills_parameter_0$schema,
            jsonSchema: { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/skills:workspaceId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_skills_parameter_0_strict$schema,
            jsonSchema: { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }
          }
        }
      ],
      cancellation: { parameter: "signal" },
      result: {
        mode: "strict",
        typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/skills:result",
        create: _ceasarxuu_dsh_agent_team_teamConfig_skills_result$schema,
        jsonSchema: { "type": "array", "items": { "type": "object", "properties": { "name": { "type": "string" }, "description": { "type": "string" } }, "required": ["name", "description"], "additionalProperties": true } }
      },
      sourceLocation: { "file": "packages/@ceasarxuu/dsh-agent-team/src/remote.ts", "line": 49, "column": 3 }
    },
    "teamConfig/switchTeam": {
      service: "teamConfig",
      invocation: { kind: "direct" },
      parameters: [
        {
          name: "sessionId",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/switchTeam:sessionId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_0$schema,
            jsonSchema: { "type": "string" }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/switchTeam:sessionId",
            create: _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_0_strict$schema,
            jsonSchema: { "type": "string" }
          }
        },
        {
          name: "assignment",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/switchTeam:assignment",
            create: _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_1$schema,
            jsonSchema: { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/switchTeam:assignment",
            create: _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_1_strict$schema,
            jsonSchema: { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }
          }
        },
        {
          name: "choice",
          source: "json",
          codec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/switchTeam:choice",
            create: _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_2$schema,
            jsonSchema: { "oneOf": [{ "type": "null", "const": null }, { "type": "object", "properties": { "id": { "type": "string" }, "revision": { "type": "number" } }, "required": ["id", "revision"], "additionalProperties": true }] }
          },
          strictCodec: {
            mode: "strict",
            typeSymbol: "@ceasarxuu/dsh-agent-team#teamConfig/switchTeam:choice",
            create: _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_parameter_2_strict$schema,
            jsonSchema: { "oneOf": [{ "type": "null", "const": null }, { "type": "object", "properties": { "id": { "type": "string" }, "revision": { "type": "number" } }, "required": ["id", "revision"], "additionalProperties": false }] }
          }
        }
      ],
      cancellation: { parameter: "signal" },
      result: {
        mode: "strict",
        typeSymbol: "@ceasarxuu/dsh-agent-team/types#SessionTeams",
        create: _ceasarxuu_dsh_agent_team_teamConfig_switchTeam_result$schema,
        jsonSchema: { "type": "object", "properties": { "active": { "oneOf": [{ "type": "null", "const": null }, { "type": "object", "properties": { "id": { "type": "string" }, "revision": { "type": "number" }, "name": { "type": "string" }, "assignment": { "type": "string" } }, "required": ["id", "revision", "name", "assignment"], "additionalProperties": true }] }, "templates": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "revision": { "type": "number" }, "name": { "type": "string" }, "roles": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" }, "kind": { "type": "string", "enum": ["commander", "worker", "reviewer", "custom"] }, "name": { "type": "string" }, "description": { "type": "string" }, "models": { "type": "array", "items": { "type": "object", "properties": { "provider": { "type": "string" }, "model": { "type": "string" }, "reasoningEffort": { "type": "string", "description": "Adapter-owned reasoning effort id; omitted means the model default." } }, "required": ["provider", "model"], "additionalProperties": true }, "description": "Ordered fallback list: index 0 is the highest priority. Always non-empty after normalization." }, "maxInstances": { "type": "number" }, "promptOverride": { "oneOf": [{ "type": "null", "const": null }, { "type": "string" }] }, "preferredSkills": { "type": "array", "items": { "type": "string" } } }, "required": ["id", "kind", "name", "description", "models", "maxInstances", "promptOverride", "preferredSkills"], "additionalProperties": true } } }, "required": ["id", "revision", "name", "roles"], "additionalProperties": true } } }, "required": ["active", "templates"], "additionalProperties": true }
      },
      sourceLocation: { "file": "packages/@ceasarxuu/dsh-agent-team/src/remote.ts", "line": 59, "column": 3 }
    }
  }
}, import_zod.z);
var typert_remote_client_default = TYPERT_REMOTE;

// src/client/copy.ts
var en = {
  title: "Agent Teams",
  newTeam: "New team",
  editTeam: "Edit team",
  deleteTeam: "Delete team",
  backToTeams: "Back to teams",
  confirmDelete: "Delete this team template?",
  deleted: "Team template deleted.",
  cancel: "Cancel",
  teamName: "Team name",
  roles: "Roles",
  addRole: "Add role",
  commander: "Commander",
  worker: "Worker",
  reviewer: "Reviewer",
  custom: "Custom",
  removeRole: "Remove role",
  roleName: "Role name",
  description: "Responsibilities",
  maxInstances: "Instance limit",
  model: "Model",
  chooseModel: "Choose a model",
  teamModels: "Models",
  modelPriorityHint: "Top to bottom is highest to lowest priority: the member runs on the first available model, and later ones are fallbacks.",
  noModels: "No model configured yet.",
  addModel: "Add model",
  removeModel: "Remove",
  moveUp: "Move up",
  moveDown: "Move down",
  reasoningEffort: "Reasoning effort",
  defaultEffort: "Model default",
  preferredSkills: "Preferred Skills",
  selectSkills: "Select skills",
  skillsSearch: "Search names or descriptions",
  noSkills: "No matching skills.",
  loadingSkills: "Loading skills\u2026",
  skillsFailed: "Could not load the DSH skills catalog.",
  modelsFailed: "Could not load the DSH model catalog.",
  prompt: "Role Prompt",
  resetPrompt: "Restore default",
  save: "Save team",
  discard: "Discard changes",
  start: "New conversation with team",
  switchTeam: "Switch team",
  busyTeam: "Finish the current work before switching teams.",
  loading: "Loading teams\u2026",
  retry: "Retry",
  saved: "Team saved.",
  selectTeam: "Team template",
  officialDefault: "DSH default",
  noTemplates: "Create a template in Settings \u2192 Agent Teams.",
  empty: "Create a team to configure roles, models and skills.",
  unavailable: "Currently unavailable",
  subagentsTitle: "Subagents",
  roleCommander: "Commander",
  roleWorker: "Worker",
  roleReviewer: "Reviewer",
  roleCustom: "Custom",
  roleTeammate: "Teammate",
  graphAgents: "agents",
  graphRunning: "Running",
  graphIdle: "Idle",
  graphError: "Could not read the team state.",
  durationStyle: "en"
};
var zh = {
  title: "\u667A\u80FD\u4F53\u56E2\u961F",
  newTeam: "\u65B0\u5EFA\u56E2\u961F",
  editTeam: "\u7F16\u8F91\u56E2\u961F",
  deleteTeam: "\u5220\u9664\u56E2\u961F",
  backToTeams: "\u8FD4\u56DE\u56E2\u961F\u5217\u8868",
  confirmDelete: "\u5220\u9664\u8FD9\u4E2A\u56E2\u961F\u6A21\u677F\uFF1F",
  deleted: "\u56E2\u961F\u6A21\u677F\u5DF2\u5220\u9664\u3002",
  cancel: "\u53D6\u6D88",
  teamName: "\u56E2\u961F\u540D\u79F0",
  roles: "\u89D2\u8272",
  addRole: "\u6DFB\u52A0\u89D2\u8272",
  commander: "Commander",
  worker: "Worker",
  reviewer: "Reviewer",
  custom: "\u81EA\u5B9A\u4E49",
  removeRole: "\u79FB\u9664\u89D2\u8272",
  roleName: "\u89D2\u8272\u540D\u79F0",
  description: "\u804C\u8D23\u8BF4\u660E",
  maxInstances: "\u5B9E\u4F8B\u4E0A\u9650",
  model: "\u6A21\u578B",
  chooseModel: "\u9009\u62E9\u6A21\u578B",
  teamModels: "\u6A21\u578B",
  modelPriorityHint: "\u4ECE\u4E0A\u5230\u4E0B\u4F18\u5148\u7EA7\u9012\u51CF\uFF1A\u6210\u5458\u4F7F\u7528\u7B2C\u4E00\u4E2A\u53EF\u7528\u7684\u6A21\u578B\uFF0C\u540E\u9762\u7684\u4F5C\u4E3A\u515C\u5E95\u3002",
  noModels: "\u8FD8\u6CA1\u6709\u914D\u7F6E\u6A21\u578B\u3002",
  addModel: "\u6DFB\u52A0\u6A21\u578B",
  removeModel: "\u79FB\u9664",
  moveUp: "\u4E0A\u79FB",
  moveDown: "\u4E0B\u79FB",
  reasoningEffort: "\u63A8\u7406\u7A0B\u5EA6",
  defaultEffort: "\u6A21\u578B\u9ED8\u8BA4",
  preferredSkills: "\u4F18\u5148\u4F7F\u7528\u7684 Skills",
  selectSkills: "\u9009\u62E9 Skills",
  skillsSearch: "\u641C\u7D22\u540D\u79F0\u6216\u7B80\u4ECB",
  noSkills: "\u6CA1\u6709\u5339\u914D\u7684 Skill\u3002",
  loadingSkills: "\u6B63\u5728\u8BFB\u53D6 Skills\u2026",
  skillsFailed: "\u65E0\u6CD5\u8BFB\u53D6 DSH \u6280\u80FD\u76EE\u5F55\u3002",
  modelsFailed: "\u65E0\u6CD5\u8BFB\u53D6 DSH \u6A21\u578B\u76EE\u5F55\u3002",
  prompt: "\u89D2\u8272 Prompt",
  resetPrompt: "\u6062\u590D\u9ED8\u8BA4",
  save: "\u4FDD\u5B58\u56E2\u961F",
  discard: "\u653E\u5F03\u4FEE\u6539",
  start: "\u7528\u6B64\u56E2\u961F\u65B0\u5EFA\u4F1A\u8BDD",
  switchTeam: "\u5207\u6362\u56E2\u961F",
  busyTeam: "\u5F53\u524D\u4EFB\u52A1\u7ED3\u675F\u540E\u53EF\u5207\u6362\u56E2\u961F\u3002",
  loading: "\u6B63\u5728\u8BFB\u53D6\u56E2\u961F\u2026",
  retry: "\u91CD\u8BD5",
  saved: "\u56E2\u961F\u5DF2\u4FDD\u5B58\u3002",
  selectTeam: "\u56E2\u961F\u6A21\u677F",
  officialDefault: "DSH \u5B98\u65B9\u9ED8\u8BA4",
  noTemplates: "\u8BF7\u5728\u300C\u8BBE\u7F6E \u2192 \u667A\u80FD\u4F53\u56E2\u961F\u300D\u65B0\u5EFA\u6A21\u677F\u3002",
  empty: "\u65B0\u5EFA\u56E2\u961F\u540E\u5373\u53EF\u914D\u7F6E\u89D2\u8272\u3001\u6A21\u578B\u548C Skills\u3002",
  unavailable: "\u5F53\u524D\u4E0D\u53EF\u7528",
  subagentsTitle: "\u5B50\u667A\u80FD\u4F53",
  roleCommander: "Commander",
  roleWorker: "Worker",
  roleReviewer: "Reviewer",
  roleCustom: "\u81EA\u5B9A\u4E49",
  roleTeammate: "\u539F\u751F\u961F\u53CB",
  graphAgents: "\u4E2A\u5B50\u667A\u80FD\u4F53",
  graphRunning: "\u8FD0\u884C\u4E2D",
  graphIdle: "\u7A7A\u95F2",
  graphError: "\u65E0\u6CD5\u8BFB\u53D6\u56E2\u961F\u72B6\u6001\u3002",
  durationStyle: "zh"
};

// src/client/SessionTemplatePicker.tsx
var import_react3 = require("react");

// src/client/styles.ts
var styles = `
.dsh-agent-team-config {
  display: grid; gap: 16px; min-width: 0;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-agent-team-config :is(h2, h3, p) { margin: 0; }
.dsh-agent-team-config h2 { font-size: 18px; }
.dsh-agent-team-config h3 { font-size: 14px; }
.dsh-agent-team-config .at-header, .dsh-agent-team-config .at-row {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
}
.dsh-agent-team-config .at-header { justify-content: space-between; }
.dsh-agent-team-config .at-templates { display: grid; gap: 8px; padding: 0; margin: 0; list-style: none; }
.dsh-agent-team-config.at-session-team { gap: 4px; padding: 0; font-size: 13px; }
/* \u4E0E\u5BBF\u4E3B\u83DC\u5355\u884C\uFF08cell\uFF09\u540C\u4E00\u5957\u5EA6\u91CF\uFF1A\u6807\u7B7E\u56FA\u5B9A\u4E0D\u6298\u884C\uFF0C\u503C\u53F3\u5BF9\u9F50\u540E\u7701\u7565\uFF0C\u7A84\u83DC\u5355\u91CC\u4E5F\u4E0D\u4F1A\u6362\u884C\u3002 */
.dsh-agent-team-config.at-session-team .at-picker-trigger {
  box-sizing: border-box; display: flex; align-items: center; gap: 6px;
  width: auto; min-width: 100%; height: 34px; padding: 0 8px;
  border: none; border-radius: var(--dsw-radius-md); background: transparent;
  color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; text-align: start;
}
@media (hover: hover) {
  .dsh-agent-team-config.at-session-team .at-picker-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
}
.dsh-agent-team-config.at-session-team .at-picker-trigger:focus-visible { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agent-team-config .at-picker-label { flex: 0 0 auto; white-space: nowrap; }
.dsh-agent-team-config .at-picker-value {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  text-align: end; color: var(--dsw-alias-label-tertiary);
}
.dsh-agent-team-config .at-picker-chevron { flex: 0 0 auto; color: var(--dsw-alias-menu-icon); }
.dsh-agent-team-config .at-picker-options { display: grid; gap: 2px; max-height: 160px; overflow: auto; }
.dsh-agent-team-config.at-session-team .at-picker-options button {
  min-height: 30px; padding: 0 8px; border: none; border-radius: var(--dsw-radius-md);
  background: transparent; text-align: start; overflow-wrap: anywhere;
}
@media (hover: hover) {
  .dsh-agent-team-config.at-session-team .at-picker-options button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
}
.dsh-agent-team-config.at-session-team .at-message { padding: 0 8px; }
.dsh-agent-team-config.at-session-team [data-primary] { justify-self: end; }
.dsh-agent-team-config .at-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.dsh-agent-team-config .at-edit, .dsh-agent-team-config .at-card {
  margin: 0; min-width: 0; display: grid; gap: 12px;
}
.dsh-agent-team-config .at-edit { border: 0; padding: 0; }
.dsh-agent-team-config .at-card {
  padding: 14px; border: 1px solid var(--dsw-alias-settings-card-stroke, #8885);
  border-radius: 12px; background: var(--dsw-alias-settings-card-fill, transparent);
}
.dsh-agent-team-config label { display: grid; gap: 6px; min-width: 0; font-size: 13px; }
.dsh-agent-team-config :is(input:not([type=checkbox]), select, textarea, button) {
  box-sizing: border-box; max-width: 100%; min-height: 32px; padding: 6px 9px;
  border: 1px solid var(--dsw-alias-border-l2, #8886); border-radius: 7px;
  background: var(--dsw-alias-bg-layer-1, transparent); color: inherit; font: inherit;
}
.dsh-agent-team-config select { padding-inline-end: 24px; }
.dsh-agent-team-config textarea { resize: vertical; line-height: 1.5; }
.dsh-agent-team-config button { cursor: pointer; }
.dsh-agent-team-config button.at-template-name { border: 0; background: transparent; padding-inline: 0; font-weight: 600; text-align: left; overflow-wrap: anywhere; }
.dsh-agent-team-config button:disabled { opacity: .52; cursor: default; }
.dsh-agent-team-config :is(button[aria-pressed=true], button[aria-checked=true], button[data-primary=true]) {
  border-color: var(--dsw-alias-state-business-primary, #527ef5);
  color: var(--dsw-alias-state-business-primary, #527ef5);
}
.dsh-agent-team-config :is(input, select, textarea, button, summary):focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, #527ef5); outline-offset: 2px;
}
.dsh-agent-team-config .at-skills { border: 0; margin: 0; padding: 0; min-width: 0; }
.dsh-agent-team-config .at-skills legend { padding: 0 0 6px; font-size: 13px; }
.dsh-agent-team-config .at-skills summary { cursor: pointer; width: fit-content; font-size: 13px; margin-block: 6px; }
.dsh-agent-team-config .at-skills input[type=search] { width: 100%; }
.dsh-agent-team-config .at-results { max-height: 220px; overflow: auto; margin: 6px 0 0; padding: 0; list-style: none; }
.dsh-agent-team-config .at-results label { grid-template-columns: auto 1fr; align-items: start; padding: 6px; cursor: pointer; }
.dsh-agent-team-config .at-results small { display: block; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-agent-team-config .at-actions { padding-top: 4px; }
.dsh-agent-team-config .at-message { font-size: 13px; white-space: pre-wrap; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-agent-team-config [role=alert] { color: var(--dsw-alias-state-error-primary, #b62c2c); }
.dsh-agent-team-config .at-model-list { display: grid; gap: 6px; margin: 0 0 8px; padding: 0; list-style: none; }
.dsh-agent-team-config .at-model-row {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0;
  padding: 6px; border: 1px solid var(--dsw-alias-border-l2, #8884); border-radius: var(--dsw-radius-md);
}
.dsh-agent-team-config .at-model-rank {
  flex: 0 0 auto; min-width: 18px; text-align: center; font-size: 12px; font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-agent-team-config .at-model-row select { flex: 1 1 140px; min-width: 120px; }
.dsh-agent-team-config .at-model-row .at-row { flex: 0 0 auto; }
`;

// src/client/TeamSettings.tsx
var import_react2 = require("react");
var import_zod3 = require("zod");

// src/shared/config.ts
var import_zod2 = require("zod");
var id = import_zod2.z.string().regex(/^[a-z][a-z0-9-]*$/);
var skillName = import_zod2.z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
var roleModelSchema = import_zod2.z.strictObject({
  provider: import_zod2.z.string().trim().min(1),
  model: import_zod2.z.string().trim().min(1),
  reasoningEffort: import_zod2.z.string().trim().min(1).optional()
});
var roleShape = import_zod2.z.strictObject({
  id,
  kind: import_zod2.z.enum(["commander", "worker", "reviewer", "custom"]),
  name: import_zod2.z.string().trim().min(1),
  description: import_zod2.z.string().trim(),
  models: import_zod2.z.array(roleModelSchema).optional(),
  model: roleModelSchema.nullable().optional(),
  maxInstances: import_zod2.z.int().positive(),
  promptOverride: import_zod2.z.string().nullable(),
  preferredSkills: import_zod2.z.array(skillName).refine((names) => new Set(names).size === names.length, "Duplicate preferred skill")
});
function normalizeRole(value2) {
  const candidates = value2.models !== void 0 && value2.models.length > 0 ? value2.models : value2.model != null ? [value2.model] : [];
  const seen = /* @__PURE__ */ new Set();
  const models = [];
  for (const model of candidates) {
    const key = `${model.provider}\0${model.model}\0${model.reasoningEffort ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(model);
  }
  return {
    id: value2.id,
    kind: value2.kind,
    name: value2.name,
    description: value2.description,
    models,
    maxInstances: value2.maxInstances,
    promptOverride: value2.promptOverride,
    preferredSkills: value2.preferredSkills
  };
}
function makeRoles(options) {
  return import_zod2.z.array(roleShape).superRefine((values, context) => {
    const ids = /* @__PURE__ */ new Set();
    let commanders = 0;
    for (const [index, value2] of values.entries()) {
      if (ids.has(value2.id)) context.addIssue({ code: "custom", path: [index, "id"], message: "Duplicate role ID" });
      ids.add(value2.id);
      if (value2.kind !== "commander") continue;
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
      if (value2.maxInstances !== 1) {
        context.addIssue({ code: "custom", path: [index, "maxInstances"], message: "Commander has exactly one seat" });
      }
    }
  });
}
var teamName = import_zod2.z.string().trim().min(1);
var draftShape = import_zod2.z.strictObject({
  id: id.nullable(),
  revision: import_zod2.z.int().nonnegative(),
  name: teamName,
  roles: makeRoles({ allowCommander: false })
}).transform((value2) => ({ ...value2, roles: value2.roles.map(normalizeRole) }));
var teamDraftSchema = draftShape;
var configShape = import_zod2.z.strictObject({
  id,
  revision: import_zod2.z.int().positive(),
  name: teamName,
  roles: makeRoles({ allowCommander: true })
}).transform((value2) => ({ ...value2, roles: value2.roles.map(normalizeRole) }));

// src/client/RoleEditor.tsx
var import_react = require("react");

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

// src/client/RoleEditor.tsx
var import_jsx_runtime = require("react/jsx-runtime");
var entryKey = (entry) => JSON.stringify([entry.provider, entry.model]);
var groupKey = (provider, model) => JSON.stringify([provider, model]);
function findModel(groups, provider, model) {
  return groups.find((group) => group.id === provider)?.models.find((item) => item.id === model);
}
function RoleEditor({ role, models, skills, skillStatus, t, onChange, remove }) {
  const [search, setSearch] = (0, import_react.useState)("");
  const query = search.trim().toLocaleLowerCase();
  const results = skills.filter((item) => `${item.name} ${item.description}`.toLocaleLowerCase().includes(query));
  const update = (changes) => onChange({ ...role, ...changes });
  const toggle = (name) => update({
    preferredSkills: role.preferredSkills.includes(name) ? role.preferredSkills.filter((skill) => skill !== name) : [...role.preferredSkills, name]
  });
  const setEntry = (index, entry) => update({
    models: role.models.map((item, itemIndex) => itemIndex === index ? entry : item)
  });
  const move = (index, offset) => {
    const next = [...role.models];
    const target = index + offset;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    update({ models: next });
  };
  const pickFirstAvailable = () => {
    for (const group of models) {
      const model = group.models[0];
      if (model !== void 0) return { provider: group.id, model: model.id };
    }
    return void 0;
  };
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { className: "at-card", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "at-grid", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [
        t("roleName"),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", { value: role.name, onChange: (event) => update({ name: event.target.value }), required: true })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [
        t("maxInstances"),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            type: "number",
            min: 1,
            max: Number.MAX_SAFE_INTEGER,
            step: 1,
            value: Number.isNaN(role.maxInstances) ? "" : role.maxInstances,
            onChange: (event) => update({ maxInstances: event.currentTarget.valueAsNumber })
          }
        )
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [
      t("description"),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", { value: role.description, onChange: (event) => update({ description: event.target.value }) })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("fieldset", { className: "at-skills", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("legend", { children: t("teamModels") }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: "at-message", children: t("modelPriorityHint") }),
      role.models.length === 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: "at-message", role: "status", children: t("noModels") }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("ol", { className: "at-model-list", children: role.models.map((entry, index) => {
        const found = findModel(models, entry.provider, entry.model);
        const efforts = found?.reasoning?.efforts ?? [];
        const keepEffort = entry.reasoningEffort !== void 0 && (efforts.some((effort) => effort.id === entry.reasoningEffort) || found === void 0);
        return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("li", { className: "at-model-row", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "at-model-rank", children: index + 1 }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("select", { "aria-label": t("model"), value: entryKey(entry), onChange: (event) => {
            const [provider, model] = JSON.parse(event.target.value);
            setEntry(index, { provider, model, ...keepEffort ? { reasoningEffort: entry.reasoningEffort } : {} });
          }, children: [
            found === void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("option", { value: entryKey(entry), disabled: true, children: [
              entry.provider,
              "/",
              entry.model,
              " \xB7 ",
              t("unavailable")
            ] }),
            models.map((group) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("optgroup", { label: group.name, children: group.models.map((model) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: groupKey(group.id, model.id), children: model.name }, model.id)) }, group.id))
          ] }),
          efforts.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
            "select",
            {
              "aria-label": t("reasoningEffort"),
              value: entry.reasoningEffort ?? "",
              onChange: (event) => {
                const effort = event.target.value;
                setEntry(index, { ...entry, ...effort === "" ? { reasoningEffort: void 0 } : { reasoningEffort: effort } });
              },
              children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "", children: t("defaultEffort") }),
                efforts.map((effort) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: effort.id, children: effort.name }, effort.id))
              ]
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "at-row", children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "button",
              {
                type: "button",
                "aria-label": t("moveUp"),
                disabled: index === 0,
                onClick: () => move(index, -1),
                children: "\u2191"
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "button",
              {
                type: "button",
                "aria-label": t("moveDown"),
                disabled: index === role.models.length - 1,
                onClick: () => move(index, 1),
                children: "\u2193"
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", onClick: () => update({ models: role.models.filter((_, itemIndex) => itemIndex !== index) }), children: t("removeModel") })
          ] })
        ] }, `${entryKey(entry)}-${index.toString()}`);
      }) }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", disabled: models.length === 0, onClick: () => {
        const entry = pickFirstAvailable();
        if (entry !== void 0) update({ models: [...role.models, entry] });
      }, children: t("addModel") })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("fieldset", { className: "at-skills", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("legend", { children: t("preferredSkills") }),
      role.preferredSkills.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "at-row", children: role.preferredSkills.map((skill) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", { type: "button", "aria-pressed": "true", onClick: () => toggle(skill), children: [
        skill,
        " \xD7"
      ] }, skill)) }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("details", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("summary", { children: t("selectSkills") }),
        skillStatus !== "ready" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: "at-message", role: "status", children: t(skillStatus === "failed" ? "skillsFailed" : "loadingSkills") }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            "input",
            {
              "aria-label": t("skillsSearch"),
              type: "search",
              placeholder: t("skillsSearch"),
              value: search,
              onChange: (event) => setSearch(event.target.value)
            }
          ),
          results.length === 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: "at-message", role: "status", children: t("noSkills") }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("ul", { className: "at-results", children: results.map((skill) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("li", { children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "checkbox",
                checked: role.preferredSkills.includes(skill.name),
                onChange: () => toggle(skill.name)
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: skill.name }),
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", { children: skill.description })
            ] })
          ] }) }, skill.name)) })
        ] })
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [
      t("prompt"),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "textarea",
        {
          rows: 9,
          value: role.promptOverride ?? defaultPrompt(role.kind),
          onChange: (event) => update({ promptOverride: event.target.value })
        }
      )
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "at-row", children: [
      role.kind !== "custom" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          disabled: role.promptOverride === null,
          onClick: () => update({ promptOverride: null }),
          children: t("resetPrompt")
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", onClick: remove, children: t("removeRole") })
    ] })
  ] });
}

// src/client/TeamSettings.tsx
var import_jsx_runtime2 = require("react/jsx-runtime");
var kinds = ["worker", "reviewer", "custom"];
function newRole(kind, index, t) {
  return {
    id: `role-${index}`,
    kind,
    name: t(kind),
    description: "",
    maxInstances: 1,
    models: [],
    promptOverride: null,
    preferredSkills: []
  };
}
function TeamSettings({ t, operations }) {
  const [teams, setTeams] = (0, import_react2.useState)();
  const [editing, setEditing] = (0, import_react2.useState)();
  const [deleting, setDeleting] = (0, import_react2.useState)();
  const [busy, setBusy] = (0, import_react2.useState)(false);
  const [error, setError] = (0, import_react2.useState)("");
  const [notice, setNotice] = (0, import_react2.useState)("");
  const [reload, setReload] = (0, import_react2.useState)(0);
  (0, import_react2.useEffect)(() => {
    let active = true;
    operations.list().then((value2) => {
      if (active) setTeams(value2);
    }, (failure) => {
      if (active) setError(errorText(failure));
    });
    return () => {
      active = false;
    };
  }, [operations, reload]);
  function open(team) {
    setError("");
    setNotice("");
    setEditing(team);
  }
  async function remove(team) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (await operations.remove(team)) setTeams((list) => list?.filter((item) => item.id !== team.id));
      setDeleting(void 0);
      setNotice(t("deleted"));
    } catch (failure) {
      setDeleting(void 0);
      setError(errorText(failure));
      setReload((value2) => value2 + 1);
    } finally {
      setBusy(false);
    }
  }
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "dsh-agent-team-config", children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("style", { children: styles }),
    editing ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
      TeamEditor,
      {
        t,
        operations,
        original: editing,
        onBack: () => {
          setEditing(void 0);
          setReload((value2) => value2 + 1);
        },
        onSaved: (team) => {
          setTeams((list) => editing.id === null ? [...list ?? [], team] : list?.map((item) => item.id === team.id ? team : item));
          setEditing(void 0);
          setNotice(t("saved"));
        }
      }
    ) : /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(import_jsx_runtime2.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "at-header", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("h2", { children: t("title") }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", "data-primary": true, disabled: teams === void 0 || deleting !== void 0 || busy, onClick: () => open({
          id: null,
          revision: 0,
          name: "",
          roles: kinds.slice(0, 2).map((kind, index) => newRole(kind, index + 1, t))
        }), children: t("newTeam") })
      ] }),
      teams === void 0 && !error && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { role: "status", children: t("loading") }),
      teams === void 0 && error && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", onClick: () => {
        setError("");
        setReload((value2) => value2 + 1);
      }, children: t("retry") }),
      teams?.length === 0 && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { className: "at-message", children: t("empty") }),
      !!teams?.length && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("ul", { className: "at-templates", children: teams.map((team) => /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("li", { className: "at-card", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "at-header", children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
            "button",
            {
              type: "button",
              className: "at-template-name",
              disabled: deleting !== void 0 || busy,
              onClick: () => open(team),
              children: team.name
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "at-row", children: [
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", disabled: deleting !== void 0 || busy, onClick: () => open(team), children: t("editTeam") }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", disabled: deleting !== void 0 || busy, onClick: () => {
              setDeleting(team.id);
              setError("");
              setNotice("");
            }, children: t("deleteTeam") })
          ] })
        ] }),
        team.roles.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { className: "at-message", children: team.roles.map((role) => role.name).join(" \xB7 ") }),
        deleting === team.id && /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "at-row", children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { children: t("confirmDelete") }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", disabled: busy, onClick: () => void remove(team), children: t("deleteTeam") }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", disabled: busy, onClick: () => setDeleting(void 0), children: t("cancel") })
        ] })
      ] }, team.id)) }),
      notice && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { className: "at-message", role: "status", children: notice }),
      error && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { className: "at-message", role: "alert", children: error })
    ] })
  ] });
}
function TeamEditor({ t, operations, original, onSaved, onBack }) {
  const [draft, setDraft] = (0, import_react2.useState)(original);
  const [activeRole, setActiveRole] = (0, import_react2.useState)(original.roles[0]?.id);
  const [busy, setBusy] = (0, import_react2.useState)(false);
  const [error, setError] = (0, import_react2.useState)("");
  const [models, setModels] = (0, import_react2.useState)([]);
  const [modelError, setModelError] = (0, import_react2.useState)(false);
  const [catalog, setCatalog] = (0, import_react2.useState)();
  (0, import_react2.useEffect)(() => {
    const controller = new AbortController();
    operations.models().then((value2) => {
      if (!controller.signal.aborted) setModels(value2.groups);
    }, () => {
      if (!controller.signal.aborted) setModelError(true);
    });
    operations.skills(controller.signal).then((skills) => {
      if (!controller.signal.aborted) setCatalog({ skills });
    }, () => {
      if (!controller.signal.aborted) setCatalog({ skills: [], failed: true });
    });
    return () => {
      controller.abort();
    };
  }, [operations]);
  const dirty = draft.id === null || JSON.stringify(draft) !== JSON.stringify(original);
  const role = draft.roles.find((item) => item.id === activeRole);
  function edit(changes) {
    setDraft((previous) => ({ ...previous, ...changes }));
    setError("");
  }
  async function save() {
    setBusy(true);
    setError("");
    try {
      onSaved(await operations.save(teamDraftSchema.parse(draft)));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(import_jsx_runtime2.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "at-header", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("h2", { children: t(draft.id === null ? "newTeam" : "editTeam") }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", disabled: busy, onClick: onBack, children: t(dirty ? "discard" : "backToTeams") })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("fieldset", { className: "at-edit", disabled: busy, children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("label", { children: [
        t("teamName"),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("input", { value: draft.name, onChange: (event) => edit({ name: event.target.value }), required: true })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "at-header", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("h3", { children: t("roles") }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("select", { "aria-label": t("addRole"), value: "", onChange: (event) => {
          const kind = kinds.find((kind2) => kind2 === event.target.value);
          if (kind === void 0) return;
          let index = draft.roles.length + 1;
          while (draft.roles.some((role2) => role2.id === `role-${index}`)) index++;
          const added = newRole(kind, index, t);
          edit({ roles: [...draft.roles, added] });
          setActiveRole(added.id);
        }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: "", disabled: true, children: t("addRole") }),
          kinds.map((kind) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: kind, children: t(kind) }, kind))
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "at-row", role: "group", "aria-label": t("roles"), children: draft.roles.map((item) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
        "button",
        {
          type: "button",
          "aria-pressed": item.id === activeRole,
          onClick: () => setActiveRole(item.id),
          children: item.name || t(item.kind)
        },
        item.id
      )) }),
      modelError && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { className: "at-message", role: "status", children: t("modelsFailed") }),
      role && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
        RoleEditor,
        {
          role,
          models,
          skills: catalog?.skills ?? [],
          skillStatus: catalog === void 0 ? "loading" : catalog.failed ? "failed" : "ready",
          t,
          onChange: (value2) => edit({ roles: draft.roles.map((item) => item.id === value2.id ? value2 : item) }),
          remove: () => {
            const roles = draft.roles.filter((item) => item.id !== role.id);
            edit({ roles });
            setActiveRole(roles[0]?.id);
          }
        },
        role.id
      ),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "at-row at-actions", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", "data-primary": true, disabled: !dirty, onClick: () => void save(), children: t("save") }) })
    ] }),
    error && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { className: "at-message", role: "alert", children: error })
  ] });
}
function errorText(error) {
  if (error instanceof import_zod3.ZodError) {
    return error.issues.map((issue) => issue.message).join("\n");
  }
  return typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
}

// src/client/SessionTemplatePicker.tsx
var import_jsx_runtime3 = require("react/jsx-runtime");
function SessionTemplatePicker(props) {
  const { sessionId, useProjection, useSession, useSessions } = props;
  const teamState = useProjection("agentTeam");
  const hasOpenTasks = teamState?.tasks.some((task) => task.status !== "completed") === true;
  const running = useSession((snapshot) => snapshot.running || snapshot.awaitingFirstTurn);
  const isChild = useSession((snapshot) => snapshot.subagent !== null);
  const isNew = useSessions((state) => {
    const session = state.byId[sessionId];
    return session?.blank === true && session.origin !== "subagent";
  });
  if (teamState?.enabled !== true || isChild) return null;
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(TemplatePicker, { ...props, isNew, locked: props.locked || running || hasOpenTasks }, sessionId);
}
function TemplatePicker({ t, operations, workspaces, sessionId, locked, dismiss, isNew }) {
  const [state, setState] = (0, import_react3.useState)();
  const [selected, setSelected] = (0, import_react3.useState)();
  const [expanded, setExpanded] = (0, import_react3.useState)(false);
  const [error, setError] = (0, import_react3.useState)("");
  const [busy, setBusy] = (0, import_react3.useState)(false);
  const applying = (0, import_react3.useRef)(false);
  const trigger = (0, import_react3.useRef)(null);
  const workspace = (0, import_react3.useSyncExternalStore)(
    (listener) => workspaces.subscribe(listener),
    () => workspaces.getSnapshot()
  ).items.find((item) => item.sessionIds.includes(sessionId));
  const active = state?.active;
  const team = state?.templates.find((item) => item.id === selected);
  const picked = selected === void 0 ? active : team;
  const changed = selected === null ? active != null : team !== void 0 && (team.id !== active?.id || team.revision !== active.revision);
  const createSession = isNew && active === null && team !== void 0;
  (0, import_react3.useEffect)(() => {
    let generation = 0;
    function load() {
      const request = ++generation;
      operations.list(sessionId).then((value2) => {
        if (request === generation) setState(value2);
      }, (failure) => {
        if (request === generation) setError(errorText(failure));
      });
    }
    const unsubscribe = operations.subscribeList(load);
    load();
    return () => {
      generation++;
      unsubscribe();
    };
  }, [operations, sessionId]);
  function choose(id2) {
    setSelected(id2);
    setExpanded(false);
    setError("");
    trigger.current?.focus();
  }
  async function apply2() {
    if (!state || !changed || !workspace || locked || applying.current) return;
    applying.current = true;
    setBusy(true);
    setError("");
    try {
      if (createSession) {
        await operations.launch(team, workspace.workspaceId, dismiss);
      } else {
        const choice = team === void 0 ? null : { id: team.id, revision: team.revision };
        setState(await operations.switchTeam(sessionId, active?.assignment ?? null, choice));
      }
      setSelected(void 0);
    } catch (failure) {
      setError(errorText(failure));
      setSelected(void 0);
      try {
        setState(await operations.list(sessionId));
      } catch {
      }
    } finally {
      applying.current = false;
      setBusy(false);
    }
  }
  if (!workspace) return null;
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "dsh-agent-team-config at-session-team", children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("style", { children: styles }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(
      "button",
      {
        ref: trigger,
        type: "button",
        role: "menuitem",
        className: "at-picker-trigger",
        "aria-expanded": expanded,
        disabled: locked || busy || state === void 0,
        onClick: () => setExpanded((open) => !open),
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "at-picker-label", children: t("selectTeam") }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "at-picker-value", children: picked?.name ?? t("officialDefault") }),
          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "at-picker-chevron", "aria-hidden": "true", children: expanded ? "\u2304" : "\u203A" })
        ]
      }
    ),
    expanded && /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "at-picker-options", role: "group", "aria-label": t("selectTeam"), children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
        "button",
        {
          type: "button",
          role: "menuitemradio",
          "aria-checked": picked == null,
          disabled: locked || busy,
          onClick: () => choose(null),
          children: t("officialDefault")
        }
      ),
      state?.templates.map((item) => /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
        "button",
        {
          type: "button",
          role: "menuitemradio",
          "aria-checked": item.id === picked?.id,
          disabled: locked || busy,
          onClick: () => choose(item.id),
          children: item.name
        },
        item.id
      ))
    ] }),
    changed && /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
      "button",
      {
        type: "button",
        role: "menuitem",
        "data-primary": true,
        disabled: locked || busy,
        onClick: () => void apply2(),
        children: t(createSession ? "start" : "switchTeam")
      }
    ),
    locked && /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { className: "at-message", children: t("busyTeam") }),
    state === void 0 && !error && /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { className: "at-message", role: "status", children: t("loading") }),
    state?.templates.length === 0 && !error && /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { className: "at-message", children: t("noTemplates") }),
    error && /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { className: "at-message", role: "alert", children: error })
  ] });
}

// src/client/TeamSubagentsSection.tsx
var import_react4 = require("react");
var import_jsx_runtime4 = require("react/jsx-runtime");
var POLL_MS = 3e3;
function activeMs(row, running, now) {
  const timing = row.projectionValues?.subagentTiming;
  if (timing === void 0) return void 0;
  if (timing.active === void 0) return timing.settledMs;
  const end = running ? now : timing.active.through;
  return (timing.settledMs ?? 0) + Math.max(0, end - timing.active.since);
}
function formatDuration(ms, zh2) {
  const total = Math.floor(Math.max(0, ms) / 1e3);
  if (total < 60) return zh2 ? `${total}\u79D2` : `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) {
    if (seconds === 0) return zh2 ? `${minutes}\u5206` : `${minutes}m`;
    return zh2 ? `${minutes}\u5206${seconds}\u79D2` : `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return zh2 ? rest === 0 ? `${hours}\u5C0F\u65F6` : `${hours}\u5C0F\u65F6${rest}\u5206` : rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
  const days = Math.floor(hours / 24);
  return zh2 ? `${days}\u5929` : `${days}d`;
}
function TeamSubagentsSection({ sessionId, t, operations, openSession, dismissOverlay, useSessions }) {
  const [graph, setGraph] = (0, import_react4.useState)();
  const [failure, setFailure] = (0, import_react4.useState)("");
  const [attempt, setAttempt] = (0, import_react4.useState)(0);
  const inFlight = (0, import_react4.useRef)(false);
  const rows = useSessions((state) => state.byId);
  (0, import_react4.useEffect)(() => {
    let alive = true;
    let timer;
    const load = () => {
      if (inFlight.current) return;
      inFlight.current = true;
      operations.graph(sessionId).then((value2) => {
        if (!alive) return;
        setGraph(value2);
        setFailure("");
      }, (error) => {
        if (alive) setFailure(error instanceof Error ? error.message : String(error));
      }).finally(() => {
        inFlight.current = false;
      });
    };
    load();
    timer = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      if (timer !== void 0) clearInterval(timer);
    };
  }, [operations, sessionId, attempt]);
  const zh2 = t("durationStyle") === "zh";
  const roleById = /* @__PURE__ */ new Map();
  for (const node of graph?.nodes ?? []) if (node.kind !== "commander") roleById.set(node.id, node);
  const children = /* @__PURE__ */ new Map();
  for (const row of Object.values(rows)) {
    if (row.sessionId === void 0) continue;
    if (row.parentSessionId !== sessionId || row.origin !== "subagent") continue;
    children.set(row.sessionId, row);
  }
  for (const node of roleById.values()) {
    if (!children.has(node.id)) children.set(node.id, { sessionId: node.id, running: node.running, title: node.name });
  }
  const ordered = [...children.values()].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
  if (ordered.length === 0) return null;
  const roleLabel = (node) => {
    switch (node?.kind) {
      case "worker":
        return t("roleWorker");
      case "reviewer":
        return t("roleReviewer");
      case "custom":
        return t("roleCustom");
      case "teammate":
        return t("roleTeammate");
      default:
        return void 0;
    }
  };
  return /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { className: "dsh-agent-team-subagents", children: [
    /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("style", { children: styles2 }),
    failure !== "" && graph === void 0 && /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("p", { className: "at-sub-message", role: "alert", children: [
      t("graphError"),
      /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("button", { type: "button", className: "at-sub-retry", onClick: () => setAttempt((value2) => value2 + 1), children: t("retry") })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("ul", { className: "at-sub-list", role: "list", children: ordered.map((row) => {
      const id2 = row.sessionId;
      const node = roleById.get(id2);
      const running = row.running === true || node?.running === true;
      const label = row.title ?? node?.name ?? id2.slice(-6);
      const tag = roleLabel(node);
      const duration = activeMs(row, running, Date.now());
      return /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("li", { className: running ? "is-running" : void 0, children: /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("button", { type: "button", className: "at-sub-row", onClick: () => {
        openSession(id2);
        dismissOverlay();
      }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { className: "at-sub-dot", "aria-hidden": "true" }),
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { className: "at-sub-name", title: label, children: label }),
        tag !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { className: `at-sub-tag kind-${node?.kind}`, children: tag }),
        duration !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { className: "at-sub-duration", children: formatDuration(duration, zh2) }),
        /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { className: "at-sub-chevron", "aria-hidden": "true", children: "\u203A" })
      ] }) }, id2);
    }) })
  ] });
}
var styles2 = `
.dsh-agent-team-subagents { display: grid; gap: 4px; min-width: 0; font-size: 13px; }
.dsh-agent-team-subagents .at-sub-list { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.dsh-agent-team-subagents .at-sub-row {
  display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0;
  min-height: 30px; padding: 2px 6px; border: 0; border-radius: 7px;
  background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer;
}
@media (hover: hover) {
  .dsh-agent-team-subagents .at-sub-row:hover { background: var(--dsw-alias-interactive-bg-hover, #8882); }
}
.dsh-agent-team-subagents .at-sub-dot {
  flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%;
  background: var(--dsw-alias-label-secondary, #999);
}
.dsh-agent-team-subagents li.is-running .at-sub-dot {
  background: var(--dsw-alias-state-success-primary, #2f9e63);
  animation: at-sub-pulse 1.2s ease-in-out infinite;
}
@keyframes at-sub-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
.dsh-agent-team-subagents .at-sub-name {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-agent-team-subagents .at-sub-tag {
  flex: 0 0 auto; padding: 0 7px; border-radius: 999px; font-size: 11px; line-height: 17px;
  border: 1px solid var(--dsw-alias-border-l2, #8886); color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-agent-team-subagents .at-sub-tag.kind-worker {
  border-color: var(--dsw-alias-state-business-primary, #527ef5); color: var(--dsw-alias-state-business-primary, #527ef5);
}
.dsh-agent-team-subagents .at-sub-tag.kind-reviewer {
  border-color: var(--dsw-alias-state-warn-primary, #b8860b); color: var(--dsw-alias-state-warn-primary, #b8860b);
}
.dsh-agent-team-subagents .at-sub-tag.kind-custom {
  border-color: var(--dsw-alias-brand-primary, #6f8dff); color: var(--dsw-alias-brand-primary, #6f8dff);
}
.dsh-agent-team-subagents .at-sub-duration {
  flex: 0 0 auto; font-size: 12px; font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-agent-team-subagents .at-sub-chevron { flex: 0 0 auto; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-agent-team-subagents .at-sub-message { margin: 0; padding: 4px 2px; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-agent-team-subagents .at-sub-retry {
  margin-inline-start: 8px; padding: 2px 10px; border: 1px solid var(--dsw-alias-border-l2, #8886);
  border-radius: 7px; background: transparent; color: inherit; font: inherit; cursor: pointer;
}
`;

// src/client/index.ts
var inject = ["locale", "remote", "slots", "uiWorkspace", "workspaces"];
function value(result) {
  if (!result.ok) throw result.error;
  return result.value;
}
function apply(ctx) {
  ctx.effect(() => ctx.remote.$mount(typert_remote_client_default), "agent-team-config: Remotes");
  ctx.effect(() => ctx.locale.register("teamConfig", { en, zh }), "agent-team-config: translations");
  ctx.inject(["remote.teamConfig", "remote.session"], (scope) => {
    const listeners = /* @__PURE__ */ new Set();
    const changed = () => {
      for (const listener of listeners) listener();
    };
    const operations = {
      list: async () => value(await scope.remote.teamConfig.list()),
      save: async (draft) => {
        const team = value(await scope.remote.teamConfig.save(draft));
        changed();
        return team;
      },
      remove: async (team) => {
        const removed = value(await scope.remote.teamConfig.deleteTemplate(team.id, team.revision));
        changed();
        return removed;
      },
      models: async () => {
        const read = scope.remote.models?.catalog ?? scope.remote.session?.modelCatalog;
        return value(await read());
      },
      skills: async (signal) => value(await scope.remote.teamConfig.skills(null, signal))
    };
    const picker = {
      list: async (sessionId) => value(await scope.remote.teamConfig.listForSession(sessionId)),
      subscribeList: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      launch: async (team, workspaceId, dismiss) => {
        const sessionId = value(await scope.remote.teamConfig.launch(team.id, team.revision, workspaceId));
        dismiss();
        scope.uiWorkspace.openSession(sessionId);
      },
      switchTeam: async (sessionId, assignment, team) => {
        const state = value(await scope.remote.teamConfig.switchTeam(sessionId, assignment, team));
        changed();
        return state;
      }
    };
    const rosterOperations = {
      graph: async (sessionId) => value(await scope.remote.teamConfig.graph(sessionId))
    };
    const label = scope.locale.bind("teamConfig");
    scope.slots.inject("settings.section", () => scope.slots.register({
      name: "settings.section",
      id: "agent-team-config",
      label: () => label("title"),
      order: 70,
      locale: "teamConfig",
      inject: () => ({ operations })
    }, TeamSettings));
    scope.slots.inject("conversation.session.panel.section", () => scope.slots.register({
      name: "conversation.session.panel.section",
      id: "subagents",
      order: 200,
      // A list slot rejects a duplicate id at the same priority; a lower priority
      // shadows the shipped renderer instead ("lowest renders").
      priority: -1,
      label: () => label("subagentsTitle"),
      locale: "teamConfig",
      inject: () => ({
        operations: rosterOperations,
        openSession: (childId) => scope.uiWorkspace.openSession(childId)
      })
    }, TeamSubagentsSection));
    scope.slots.inject("conversation.input.model.options", () => scope.slots.register({
      name: "conversation.input.model.options",
      id: "agent-team-config",
      order: 70,
      locale: "teamConfig",
      inject: () => ({ operations: picker, workspaces: scope.workspaces.list })
    }, SessionTemplatePicker));
  });
}

    return module.exports;
  },
});
