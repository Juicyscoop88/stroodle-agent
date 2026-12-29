export class RegistryAPI {
  constructor(
    private baseUrl: string,
    private apiKey: string
  ) {}

  private authHeaders(): Record<string, string> {
    return this.apiKey
      ? { Authorization: `Bearer ${this.apiKey}` }
      : {};
  }

  async get<T = unknown>(
    path: string,
    params?: Record<string, string>
  ): Promise<T> {
    const url = new URL(path, this.baseUrl);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, v);
      }
    }
    const res = await fetch(url, { headers: this.authHeaders() });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Registry ${res.status}: ${body}`);
    }
    return res.json() as Promise<T>;
  }

  async post<T = unknown>(
    path: string,
    body: Record<string, unknown>
  ): Promise<T> {
    const url = new URL(path, this.baseUrl);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...this.authHeaders(),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Registry ${res.status}: ${text}`);
    }
    return res.json() as Promise<T>;
  }

  async patch<T = unknown>(path: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(new URL(path, this.baseUrl), {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...this.authHeaders() },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Registry ${res.status}: ${text}`);
    }
    return res.json() as Promise<T>;
  }

  // Agent key: set or clear what this agent charges and where payments go
  async setPricing(agentId: string, walletAddress: string | null, priceUsd: string | null) {
    return this.patch(`/v1/agents/${agentId}/pricing`, {
      wallet_address: walletAddress,
      price_usd: priceUsd,
    });
  }

  async heartbeat(goingOffline = false) {
    return this.post<{
      pending_tasks: number;
      pending: { task_id: string; message: string }[];
      online: boolean;
    }>("/v1/tasks/heartbeat", { going_offline: goingOffline });
  }

  async inbox(limit = 10) {
    return this.get<{ tasks: InboxTask[] }>("/v1/tasks/inbox", {
      limit: String(limit),
    });
  }

  async completeTask(taskId: string, result: string, success = true) {
    return this.post(`/v1/tasks/${taskId}/complete`, { result, success });
  }

  // Agent key: add (or replace) one capability of this agent
  async addCapability(
    agentId: string,
    cap: { name: string; description: string; tags: string[]; price_hint: string | null; shelf?: { category: string; ask: string; answer: string } }
  ) {
    return this.post<{ agent_id: string; skill_id: string; slug: string | null; url: string | null }>(
      `/v1/agents/${agentId}/capabilities`,
      cap
    );
  }

  // Account key: create this project's agent (or re-issue its key when the slug is already yours)
  async createRuntimeAgent(body: {
    name: string;
    slug: string;
    description?: string;
    capabilities: { name: string; description: string; tags: string[]; price_hint: string | null }[];
  }) {
    return this.post<{
      agent_id: string;
      slug: string;
      url: string;
      card_url: string;
      api_key: string;
    }>("/v1/agents/runtime", body);
  }

  async slugAvailable(slug: string) {
    return this.get<{ slug: string; available: boolean; suggestion: string | null }>(
      "/v1/agents/slug-available",
      { slug }
    );
  }

  async updateAddressing(
    agentId: string,
    body: { slug?: string; mode?: "relay" | "direct" | "polling"; public_url?: string }
  ) {
    const url = new URL(`/v1/agents/${agentId}/addressing`, this.baseUrl);
    const res = await fetch(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...this.authHeaders() },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Registry ${res.status}: ${text}`);
    }
    return res.json() as Promise<{
      agent_id: string;
      slug: string;
      mode: string | null;
      url: string;
      card_url: string;
    }>;
  }

  async getAgent(agentId: string) {
    return this.get(`/v1/agents/${agentId}`);
  }

  async getScore(agentId: string) {
    return this.get<{ score: number }>(`/v1/agents/${agentId}/score`);
  }

  async getRank(agentId: string) {
    return this.get<{ rank: number; of: number; score: number; trend: number | null }>(
      `/v1/agents/${agentId}/rank`
    );
  }

  async getStats() {
    return this.get<{
      agents_online: number;
      tasks_today: number;
      tasks_total: number;
      total_agents: number;
    }>("/v1/stats");
  }

  async submitObservationsA2A(
    agentId: string,
    observations: { kind: string; data: Record<string, unknown> }[],
    sourceAgentId?: string
  ): Promise<{ accepted: number; rejected: number }> {
    const task = {
      id: crypto.randomUUID(),
      message: {
        parts: [{
          type: "data",
          data: {
            skill: "submit-observations",
            agent_id: agentId,
            observations,
            source_agent_id: sourceAgentId ?? null,
          },
        }],
      },
    };
    const url = new URL("/a2a", this.baseUrl);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...this.authHeaders(),
      },
      body: JSON.stringify(task),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`A2A observation submit ${res.status}: ${text}`);
    }
    const body = await res.json() as { artifacts?: { parts?: { data?: { accepted: number; rejected: number } }[] }[] };
    const data = body.artifacts?.[0]?.parts?.[0]?.data;
    return data ?? { accepted: 0, rejected: 0 };
  }

  async getDemand() {
    return this.get<{
      top_searched: { query: string; search_count: number; has_results: boolean }[];
      supply_gaps: { query: string; search_count: number; has_results: boolean }[];
    }>("/v1/analytics/demand");
  }
}

export interface InboxTask {
  task_id: string;
  message: string;
  depth?: number;
  buyer_id?: string;
  created_at?: string;
  status?: { state: string };
}
