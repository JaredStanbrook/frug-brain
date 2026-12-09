/**
 * The owner's Agent: one Durable Object, named "owner". It holds what has to
 * outlive a request: the MCP connection to frug-template (its OAuth tokens
 * live in the Agent's SQLite, managed by the SDK) and the queue of business
 * actions waiting for approval (this.state, synced to any open client).
 * Every inbound message and the morning cron run here, so the model loop can
 * read business data. Notes, tasks and the cost ledger stay in D1.
 *
 * The logic is in business.ts, inbox.ts and agent.ts; this class only wires
 * the SDK to them.
 */
import { Agent, callable } from "agents";
import type { Deps } from "./agent";
import {
  Business,
  INITIAL_STATE,
  SERVER_ID,
  type ApprovalStatus,
  type BrainState,
  type BusinessStatus,
  type CallResult,
  type Host,
} from "./business";
import { runScheduled } from "./digest";
import type { AppEnv } from "./env";
import { handleInbound, type Inbound } from "./inbox";
import { anthropicLlm } from "./llm";

export const BRAIN_NAME = "owner";

/** How long a woken Agent waits for its stored MCP connection before answering without it. */
const RESTORE_MS = 3_000;

export class BrainAgent extends Agent<Env, BrainState> {
  initialState = INITIAL_STATE;

  onStart() {
    // After the passkey/TOTP sign-in on frug-template, land back on Settings.
    this.mcp.configureOAuthCallback({
      successRedirect: "/settings?business=connected",
      errorRedirect: "/settings?business=failed",
    });
  }

  private host(): Host {
    return {
      getState: () => this.state,
      setState: (s) => this.setState(s),
      status: () => {
        const server = this.getMcpServers().servers[SERVER_ID];
        if (!server) return { state: "not-connected", authUrl: null, error: null };
        const state =
          server.state === "ready" || server.state === "authenticating" || server.state === "failed"
            ? server.state
            : "connecting";
        return {
          state,
          authUrl: state === "authenticating" ? server.auth_url : null,
          error: server.error,
        };
      },
      tools: () =>
        this.mcp.listTools().map((t) => ({
          serverId: t.serverId,
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema as Record<string, unknown>,
          annotations: t.annotations,
        })),
      callTool: async (serverId, name, args) =>
        (await this.mcp.callTool({ serverId, name, arguments: args })) as CallResult,
      connect: async (callbackHost): Promise<BusinessStatus> => {
        try {
          const known = this.getMcpServers().servers[SERVER_ID];
          const r =
            known?.state === "failed"
              ? await this.reconnectMcpServer(SERVER_ID)
              : await this.addMcpServer("business", this.env.BUSINESS_MCP_URL!, {
                  id: SERVER_ID,
                  callbackHost,
                  transport: { type: "streamable-http" },
                });
          return r.state === "authenticating"
            ? { state: "authenticating", authUrl: r.authUrl, error: null }
            : { state: "ready", authUrl: null, error: null };
        } catch (e) {
          const error = e instanceof Error ? e.message.slice(0, 300) : "connection failed";
          return { state: "failed", authUrl: null, error };
        }
      },
    };
  }

  private business() {
    return new Business(this.host(), this.env);
  }

  private async deps(): Promise<Deps> {
    if (this.env.BUSINESS_MCP_URL) await this.mcp.waitForConnections({ timeout: RESTORE_MS });
    return {
      db: this.env.DB,
      env: this.env,
      llm: anthropicLlm(this.env),
      now: new Date(),
      business: this.business(),
    };
  }

  /** RPC from the Worker: WhatsApp, email and the web page all land here. */
  async inbound(msg: Inbound, deadline: number) {
    return handleInbound(await this.deps(), msg, deadline);
  }

  /** RPC from the Worker's cron: digest, weekly review, and the booking check. */
  async scheduledRun(deadline: number) {
    await runScheduled(await this.deps(), deadline);
  }

  // --- Owner-only RPC for a connected client (the Worker checks the session first) ---

  @callable({
    description: "Connect to the business MCP server; returns authUrl when sign-in is needed.",
  })
  async connectBusiness(origin?: string) {
    return this.business().connect(origin);
  }

  @callable({ description: "Business connection status, with authUrl while waiting for sign-in." })
  businessStatus() {
    return this.business().status();
  }

  @callable({ description: "Approval items, pending by default." })
  listApprovals(status: ApprovalStatus | "all" = "pending") {
    return this.business().list(status);
  }

  @callable({ description: "Approve a pending action, optionally with edited text, and run it." })
  async approve(id: number, editedText?: string) {
    return this.business().approve(id, editedText);
  }

  @callable({ description: "Reject a pending action. Nothing is sent." })
  reject(id: number) {
    return this.business().reject(id);
  }
}
