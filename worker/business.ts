/**
 * The owner's live business data (bookings, clients, quote requests), read
 * from frug-template's /mcp server, with a hard line between reading and
 * acting. Read-only tools run whenever the model asks. Everything else
 * (sending a WhatsApp message, emailing a quote, changing a record) is only
 * queued here as a pending approval, and runs after the owner says yes.
 *
 * This module never touches the Agent class: BrainAgent hands it a Host
 * (state, MCP status, tools, callTool), so tests can drive every transition
 * with a fake.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { MCPAuthorizationRequiredError } from "agents/mcp/client";
import type { AppEnv } from "./env";

export const SERVER_ID = "business";

export type ApprovalStatus = "pending" | "approved" | "sent" | "rejected" | "failed";

export interface Approval {
  id: number;
  status: ApprovalStatus;
  /** One line for the owner: who and what. */
  summary: string;
  recipient: string | null;
  /** whatsapp, email, record... as the model described it. */
  channel: string | null;
  /** The booking, client or quote request this came from. */
  recordId: string | null;
  /** The drafted message, when the action carries one. */
  text: string | null;
  /** Which argument of the MCP tool holds `text`, so an edit reaches the call. */
  textField: string | null;
  /** The deferred MCP call. Runs only from approve(). */
  action: { serverId: string; tool: string; arguments: Record<string, unknown> };
  createdAt: string;
  decidedAt: string | null;
  error: string | null;
}

export type ConnectionState =
  "off" | "not-connected" | "authenticating" | "connecting" | "ready" | "failed";

export interface BusinessStatus {
  state: ConnectionState;
  /** Where the owner signs in (passkey or TOTP on frug-template), while authenticating. */
  authUrl: string | null;
  error: string | null;
}

export interface BrainState {
  business: BusinessStatus;
  approvals: Approval[];
  nextApprovalId: number;
}

export const INITIAL_STATE: BrainState = {
  business: { state: "not-connected", authUrl: null, error: null },
  approvals: [],
  nextApprovalId: 1,
};

export interface McpTool {
  serverId: string;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface CallResult {
  content?: unknown;
  isError?: boolean;
}

/** What BrainAgent provides. */
export interface Host {
  getState(): BrainState;
  setState(state: BrainState): void;
  /** Live connection status, from getMcpServers(). */
  status(): BusinessStatus;
  tools(): McpTool[];
  callTool(serverId: string, name: string, args: Record<string, unknown>): Promise<CallResult>;
  /**
   * addMcpServer (or reconnect); resolves with the status after it settles.
   * `callbackHost` is this Worker's origin, for the OAuth redirect back.
   */
  connect(callbackHost: string): Promise<BusinessStatus>;
}

type Tool = Anthropic.Beta.Messages.BetaTool;

/** Decided items kept for the record; pending ones are never dropped. */
const KEEP_DECIDED = 30;
const MAX_PENDING = 50;
/** A record gets one queued action per tool in this window, so a re-run check doesn't double up. */
const DEDUPE_MS = 20 * 3_600_000;
/** Read results go into the prompt; past this they're cut, and the model is told so. */
const MAX_RESULT_CHARS = 8_000;

const nullable = { anyOf: [{ type: "string" }, { type: "null" }] };

// Static: same text every request, so it caches with the rest of the tool list.
export const PROPOSE_TOOL: Tool = {
  name: "propose_action",
  description:
    "Queue a business action that sends a message or changes a record (a write tool on the business server) for the owner's approval. Nothing runs until they approve. Put the message in `text` and name the argument it belongs in as `text_field`; set `voice` (e.g. whatsapp-clients, quotes-formal) to redraft `text` in the owner's style first. `arguments_json` is the tool's full arguments as a JSON object.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      tool: { type: "string" },
      arguments_json: { type: "string" },
      summary: { type: "string" },
      recipient: nullable,
      channel: nullable,
      record_id: nullable,
      text: nullable,
      text_field: nullable,
      voice: nullable,
    },
    required: [
      "tool",
      "arguments_json",
      "summary",
      "recipient",
      "channel",
      "record_id",
      "text",
      "text_field",
      "voice",
    ],
    additionalProperties: false,
  },
};

export interface ProposeInput {
  tool: string;
  arguments_json: string;
  summary: string;
  recipient: string | null;
  channel: string | null;
  record_id: string | null;
  text: string | null;
  text_field: string | null;
}

export const label = (id: number) => `m${id}`;

/** Read-only by the server's own annotation, or because the owner listed it in MCP_READ_TOOLS. */
export function isReadOnly(tool: McpTool, env: AppEnv) {
  const listed = (env.MCP_READ_TOOLS ?? "")
    .split(",")
    .map((s) => s.trim())
    .includes(tool.name);
  return listed || (tool.annotations?.readOnlyHint === true && !tool.annotations.destructiveHint);
}

/** An MCP input schema as Claude's input_schema: always an object, without the `$schema` dialect tag zod adds. */
const schemaFor = (schema: Record<string, unknown>) => {
  const { $schema: _dialect, ...rest } = schema;
  return { ...rest, type: "object" } as Tool["input_schema"];
};

const llmName = (name: string) => `biz_${name.replace(/[^a-zA-Z0-9_-]/g, "_")}`.slice(0, 64);

const resultText = (r: CallResult) => {
  const parts = Array.isArray(r.content) ? r.content : [];
  const text = parts
    .map((p: { type?: string; text?: string }) => (p?.type === "text" ? p.text : JSON.stringify(p)))
    .join("\n");
  return text || "(empty result)";
};

const authUrlOf = (e: unknown) =>
  e instanceof MCPAuthorizationRequiredError
    ? (safeUrl(e.authUrl) ?? "(sign-in link withheld: not a web address)")
    : null;

const argValue = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/**
 * What the owner approves: the real tool and every argument it will run with.
 * The model's summary is a heading only; recipient and channel are its own
 * labels and can disagree with the arguments, so they're never shown as the target.
 */
export function approvalLine(a: Approval) {
  const rec = a.recordId ? ` · ${a.recordId}` : "";
  const args = Object.entries(a.action.arguments).map(([k, v]) => `${k}: ${argValue(v)}`);
  return `${label(a.id)} ${a.summary}${rec}\nRuns ${a.action.tool} with:\n${args.join("\n") || "(no arguments)"}`;
}

/** Arguments to show beside the editable text on the web page. */
export const otherArgs = (a: Approval) =>
  Object.entries(a.action.arguments)
    .filter(([k]) => k !== a.textField)
    .map(([k, v]) => `${k}: ${argValue(v)}`);

/** A sign-in link from the server, only if it's a web link (never javascript: and the like). */
export const safeUrl = (u: string | null | undefined) =>
  u && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])/i.test(u) ? u : null;

const cleanStatus = (s: BusinessStatus): BusinessStatus => ({ ...s, authUrl: safeUrl(s.authUrl) });

export class Business {
  constructor(
    private host: Host,
    private env: AppEnv,
    private now: () => Date = () => new Date(),
  ) {}

  /** Refreshes the stored status from the live connection and returns it. */
  status(): BusinessStatus {
    const live = this.env.BUSINESS_MCP_URL
      ? cleanStatus(this.host.status())
      : { state: "off" as const, authUrl: null, error: null };
    const s = this.host.getState();
    if (JSON.stringify(s.business) !== JSON.stringify(live))
      this.host.setState({ ...s, business: live });
    return live;
  }

  ready() {
    return this.status().state === "ready";
  }

  async connect(origin?: string): Promise<BusinessStatus> {
    if (!this.env.BUSINESS_MCP_URL) return this.status();
    const callbackHost = origin || this.env.APP_URL;
    if (!callbackHost) {
      return { state: "failed", authUrl: null, error: "set APP_URL, or connect from Settings" };
    }
    const s = cleanStatus(await this.host.connect(callbackHost));
    this.host.setState({ ...this.host.getState(), business: s });
    return s;
  }

  private tools() {
    return this.ready() ? this.host.tools().filter((t) => t.serverId === SERVER_ID) : [];
  }

  readTools() {
    return this.tools().filter((t) => isReadOnly(t, this.env));
  }

  writeTools() {
    return this.tools().filter((t) => !isReadOnly(t, this.env));
  }

  /** The tools the model sees: read tools as biz_*, writes only through propose_action. */
  llmTools(): Tool[] {
    const reads: Tool[] = this.readTools().map((t) => ({
      name: llmName(t.name),
      description: `Read-only business data. ${t.description ?? t.name}`.slice(0, 1024),
      input_schema: schemaFor(t.inputSchema),
    }));
    const writes = this.writeTools();
    if (!writes.length) return reads;
    return [
      ...reads,
      {
        ...PROPOSE_TOOL,
        description: `${PROPOSE_TOOL.description} Write tools: ${writes.map((t) => t.name).join(", ")}.`,
      },
    ];
  }

  /** Runs a read tool by its biz_* name. Write tools are refused here, whatever the name. */
  async read(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: string; error?: true; authUrl?: string }> {
    const tool = this.readTools().find((t) => llmName(t.name) === name);
    if (!tool) return { content: `No read-only business tool ${name}.`, error: true };
    try {
      const r = await this.host.callTool(SERVER_ID, tool.name, args);
      let text = resultText(r);
      if (text.length > MAX_RESULT_CHARS) {
        text = `${text.slice(0, MAX_RESULT_CHARS)}\n…(${text.length - MAX_RESULT_CHARS} more characters cut; narrow the query)`;
      }
      return r.isError ? { content: text, error: true } : { content: text };
    } catch (e) {
      const authUrl = authUrlOf(e);
      if (authUrl) {
        this.status();
        return {
          content: "Business data needs the owner to sign in again. Tell them; the link is added.",
          error: true,
          authUrl,
        };
      }
      // Server down, timeout, a 500: the model says it couldn't reach the data, the owner still gets a reply.
      const why = e instanceof Error ? e.message.slice(0, 200) : "unknown error";
      return { content: `Business server error: ${why}`, error: true };
    }
  }

  /** Queues a write for approval. Never calls the tool. */
  propose(p: ProposeInput): { content: string; error?: true; id?: number } {
    const tool = this.tools().find((t) => t.name === p.tool);
    if (!tool) return { content: `No business tool ${p.tool}.`, error: true };
    if (isReadOnly(tool, this.env)) {
      return { content: `${p.tool} is read-only: call biz_ tools directly.`, error: true };
    }
    let args: unknown;
    try {
      args = JSON.parse(p.arguments_json);
    } catch {
      return { content: "arguments_json is not valid JSON.", error: true };
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return { content: "arguments_json must be a JSON object.", error: true };
    }
    const argsObj = { ...(args as Record<string, unknown>) };
    if (p.text_field && p.text) argsObj[p.text_field] = p.text;

    const state = this.host.getState();
    const now = this.now();
    if (p.record_id) {
      const dupe = state.approvals.find(
        (a) =>
          a.action.tool === p.tool &&
          a.recordId === p.record_id &&
          a.status !== "rejected" &&
          a.status !== "failed" &&
          now.getTime() - Date.parse(a.createdAt) < DEDUPE_MS,
      );
      if (dupe) return { content: `Already queued as ${label(dupe.id)}.`, id: dupe.id };
    }
    if (state.approvals.filter((a) => a.status === "pending").length >= MAX_PENDING) {
      return { content: `${MAX_PENDING} actions already wait for approval.`, error: true };
    }

    const item: Approval = {
      id: state.nextApprovalId,
      status: "pending",
      summary: p.summary.slice(0, 200),
      recipient: p.recipient,
      channel: p.channel,
      recordId: p.record_id,
      text: p.text,
      textField: p.text_field && p.text ? p.text_field : null,
      action: { serverId: SERVER_ID, tool: p.tool, arguments: argsObj },
      createdAt: now.toISOString(),
      decidedAt: null,
      error: null,
    };
    this.save([...state.approvals, item], state.nextApprovalId + 1);
    return {
      content: `Queued ${label(item.id)} for approval. Nothing is sent until the owner replies "yes ${label(item.id)}".`,
      id: item.id,
    };
  }

  list(status: ApprovalStatus | "all" = "pending") {
    const all = this.host.getState().approvals;
    return status === "all" ? all : all.filter((a) => a.status === status);
  }

  /**
   * The owner's yes, optionally with their edit of the text. The item is
   * claimed (pending -> approved) before the first await, so two quick yeses
   * run the tool once.
   */
  async approve(id: number, editedText?: string): Promise<string> {
    const item = this.list("all").find((a) => a.id === id);
    if (!item || item.status !== "pending") return `No pending action ${label(id)}.`;
    if (editedText !== undefined && !item.textField) {
      return `${label(id)} has no message text to edit. Reply "yes ${label(id)}" or "no ${label(id)}".`;
    }
    const status = this.status();
    if (status.state !== "ready") {
      return status.authUrl
        ? `Sign in to the business first: ${status.authUrl}\n${label(id)} is still waiting.`
        : `The business server isn't connected (${status.state}). ${label(id)} is still waiting.`;
    }

    const args = { ...item.action.arguments };
    let text = item.text;
    if (editedText !== undefined) {
      text = editedText.trim();
      args[item.textField!] = text;
    }
    this.patch(id, {
      status: "approved",
      text,
      action: { ...item.action, arguments: args },
      decidedAt: this.now().toISOString(),
    });

    try {
      const r = await this.host.callTool(item.action.serverId, item.action.tool, args);
      if (r.isError) {
        const why = resultText(r).slice(0, 300);
        this.patch(id, { status: "failed", error: why });
        return `${label(id)} failed: ${why}`;
      }
      this.patch(id, { status: "sent" });
      return `Done: ${label(id)} ${item.summary}.`;
    } catch (e) {
      const authUrl = authUrlOf(e);
      if (authUrl) {
        // Not sent: put it back so the owner can approve again after signing in.
        this.patch(id, { status: "pending", decidedAt: null });
        this.status();
        return `Sign in to the business again: ${authUrl}\n${label(id)} was not sent and is still waiting.`;
      }
      const why = e instanceof Error ? e.message.slice(0, 300) : "unknown error";
      this.patch(id, { status: "failed", error: why });
      return `${label(id)} failed: ${why}`;
    }
  }

  reject(id: number): string {
    const item = this.list("all").find((a) => a.id === id);
    if (!item || item.status !== "pending") return `No pending action ${label(id)}.`;
    this.patch(id, { status: "rejected", decidedAt: this.now().toISOString() });
    return `Discarded ${label(id)}.`;
  }

  private patch(id: number, change: Partial<Approval>) {
    const s = this.host.getState();
    this.save(
      s.approvals.map((a) => (a.id === id ? { ...a, ...change } : a)),
      s.nextApprovalId,
    );
  }

  private save(approvals: Approval[], nextApprovalId: number) {
    const open = approvals.filter((a) => a.status === "pending" || a.status === "approved");
    const decided = approvals
      .filter((a) => a.status !== "pending" && a.status !== "approved")
      .slice(-KEEP_DECIDED);
    const keep = new Set([...open, ...decided]);
    this.host.setState({
      ...this.host.getState(),
      approvals: approvals.filter((a) => keep.has(a)),
      nextApprovalId,
    });
  }
}
