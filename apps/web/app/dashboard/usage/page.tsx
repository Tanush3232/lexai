"use client";
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useAuthStore } from "@/lib/stores/auth-store";
import { usageApi, UsageFilterParams } from "@/lib/api";

// ─── Types ──────────────────────────────────────────────────────────────────

interface Summary {
  total_calls: number;
  total_tokens: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
}

interface CategoryRow {
  category: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  total_cost_usd: number;
  cost_share_pct: number;
  features: string[];
}

interface ModelRow {
  provider: string;
  model: string;
  calls: number;
  total_tokens: number;
  total_cost_usd: number;
}

interface FeatureRow {
  feature_name: string;
  category: string;
  calls: number;
  total_tokens: number;
  total_cost_usd: number;
}

interface DailyRow {
  date: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  total_cost_usd: number;
}

interface LogRow {
  id: string;
  provider: string;
  model: string;
  feature_name: string;
  category: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cost_usd: number;
  user_id: string | null;
  created_at: string;
  input_rate_per_1m: number;
  output_rate_per_1m: number;
  input_cost_usd: number;
  output_cost_usd: number;
  tier_note: string;
}

interface FilterOptions {
  categories: string[];
  models: string[];
  providers: string[];
  features: { feature_name: string; category: string }[];
}

type DatePreset = "all" | "today" | "7d" | "30d" | "custom";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fmtCost(v: number) {
  if (v === 0) return "$0.00";
  if (v < 0.000001) return `$${v.toExponential(2)}`;
  if (v < 0.01) return `$${v.toFixed(6)}`;
  return `$${v.toFixed(4)}`;
}

function fmtTokens(v: number) {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}

function toISODate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function presetDates(preset: DatePreset): { start?: string; end?: string } {
  const now = new Date();
  const today = toISODate(now);
  if (preset === "today") return { start: today, end: today };
  if (preset === "7d") {
    const start = new Date(now);
    start.setUTCDate(start.getUTCDate() - 6);
    return { start: toISODate(start), end: today };
  }
  if (preset === "30d") {
    const start = new Date(now);
    start.setUTCDate(start.getUTCDate() - 29);
    return { start: toISODate(start), end: today };
  }
  return {};
}

const CATEGORY_COLORS: Record<string, string> = {
  Translation: "#2563eb",
  "Ingestion & OCR": "#7c3aed",
  "Chat & Document Q&A": "#059669",
  "Contract Drafting": "#d97706",
  "Web Search": "#0891b2",
  Embeddings: "#6366f1",
  Other: "#64748b",
};

const TH_STYLE: React.CSSProperties = {
  padding: "12px 16px",
  textAlign: "left",
  fontSize: "11px",
  fontWeight: 700,
  color: "var(--text3)",
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  whiteSpace: "nowrap",
};

const TD_STYLE: React.CSSProperties = {
  padding: "12px 16px",
  fontSize: "13px",
  color: "var(--text)",
  borderBottom: "1px solid var(--border)",
};

const SELECT_STYLE: React.CSSProperties = {
  padding: "6px 10px",
  fontSize: "12px",
  borderRadius: "8px",
  border: "1px solid var(--border)",
  background: "var(--white)",
  color: "var(--text)",
  minWidth: "150px",
};

// ─── Page ───────────────────────────────────────────────────────────────────

export default function UsagePage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { user, _hasHydrated } = useAuthStore();

  const [datePreset, setDatePreset] = useState<DatePreset>("all");
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedFeature, setSelectedFeature] = useState("");
  const [logsPage, setLogsPage] = useState(1);
  const [tooltipRowId, setTooltipRowId] = useState<string | null>(null);
  const [recalcState, setRecalcState] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [recalcMsg, setRecalcMsg] = useState("");
  const [showPricing, setShowPricing] = useState(false);

  // Guard: ops admin only
  useEffect(() => {
    if (_hasHydrated && user?.role !== "ops_admin") {
      router.replace("/dashboard");
    }
  }, [_hasHydrated, user, router]);

  const filters: UsageFilterParams = useMemo(() => {
    const p: UsageFilterParams = {};
    if (datePreset === "custom") {
      if (customStart) p.start_date = customStart;
      if (customEnd) p.end_date = customEnd;
    } else if (datePreset !== "all") {
      const range = presetDates(datePreset);
      if (range.start) p.start_date = range.start;
      if (range.end) p.end_date = range.end;
    }
    if (selectedCategory) p.category = selectedCategory;
    if (selectedModel) p.model = selectedModel;
    if (selectedFeature) p.feature_name = selectedFeature;
    return p;
  }, [datePreset, customStart, customEnd, selectedCategory, selectedModel, selectedFeature]);

  // Reset pagination when filters change
  useEffect(() => {
    setLogsPage(1);
  }, [filters]);

  const { data: filterOpts } = useQuery<FilterOptions>({
    queryKey: ["usage-filters"],
    queryFn: () => usageApi.filters().then((r) => r.data),
    staleTime: 60_000,
  });

  const { data: summary, isLoading: loadSummary } = useQuery<Summary>({
    queryKey: ["usage-summary", filters],
    queryFn: () => usageApi.summary(filters).then((r) => r.data),
    refetchInterval: 60_000,
  });

  const categoryQueryParams = useMemo(() => {
    const { category: _ignored, feature_name: _ignoredF, ...rest } = filters;
    return rest;
  }, [filters]);

  const { data: byCategory = [], isLoading: loadCategory } = useQuery<CategoryRow[]>({
    queryKey: ["usage-by-category", categoryQueryParams],
    queryFn: () => usageApi.byCategory(categoryQueryParams).then((r) => r.data),
    refetchInterval: 60_000,
  });

  const { data: byModel = [], isLoading: loadModel } = useQuery<ModelRow[]>({
    queryKey: ["usage-by-model", filters],
    queryFn: () => usageApi.byModel(filters).then((r) => r.data),
    refetchInterval: 60_000,
  });

  const { data: byFeature = [], isLoading: loadFeature } = useQuery<FeatureRow[]>({
    queryKey: ["usage-by-feature", filters],
    queryFn: () => usageApi.byFeature(filters).then((r) => r.data),
    refetchInterval: 60_000,
  });

  const { data: daily = [], isLoading: loadDaily } = useQuery<DailyRow[]>({
    queryKey: ["usage-daily", filters],
    queryFn: () => usageApi.daily(filters).then((r) => r.data),
    refetchInterval: 60_000,
  });

  const { data: logs = [], isLoading: loadLogs } = useQuery<LogRow[]>({
    queryKey: ["usage-logs", logsPage, filters],
    queryFn: () => usageApi.logs(logsPage, 50, filters).then((r) => r.data),
    refetchInterval: 30_000,
  });

  if (!_hasHydrated || user?.role !== "ops_admin") return null;

  const hasActiveFilters =
    datePreset !== "all" || !!selectedCategory || !!selectedModel || !!selectedFeature;

  function resetAllFilters() {
    setDatePreset("all");
    setCustomStart("");
    setCustomEnd("");
    setSelectedCategory("");
    setSelectedModel("");
    setSelectedFeature("");
  }

  async function handleRecalculate() {
    setRecalcState("loading");
    setRecalcMsg("");
    try {
      const res = await usageApi.recalculateCosts();
      setRecalcMsg(res.data.message ?? "Costs updated.");
      setRecalcState("done");
      await queryClient.invalidateQueries();
    } catch {
      setRecalcMsg("Recalculation failed.");
      setRecalcState("error");
    }
  }

  const maxDailyCost = Math.max(...daily.map((d) => d.total_cost_usd), 0.000001);
  const availableFeatures = (filterOpts?.features ?? []).filter(
    (f) => !selectedCategory || f.category === selectedCategory
  );

  return (
    <div className="fade-in">
      {/* ── Header ── */}
      <div
        className="page-header"
        style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}
      >
        <div>
          <h1>LLM Usage & Cost Analytics</h1>
          <p>
            Track spend across Translation, Ingestion &amp; OCR, Chat, Drafting, Web Search, and Embeddings — filter by date, category, feature, or model.
          </p>
        </div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "6px" }}>
          <button
            onClick={handleRecalculate}
            disabled={recalcState === "loading"}
            style={{
              padding: "8px 16px", fontSize: "13px", fontWeight: 600,
              border: "1px solid var(--border)", borderRadius: "8px",
              background: recalcState === "loading" ? "var(--bg2)" : "var(--white)",
              color: recalcState === "error" ? "#dc2626" : recalcState === "done" ? "#16a34a" : "var(--text)",
              cursor: recalcState === "loading" ? "not-allowed" : "pointer",
              whiteSpace: "nowrap",
            }}
          >
            {recalcState === "loading" ? "Recalculating…" : "↻ Recalculate Costs"}
          </button>
          {recalcMsg && (
            <span style={{ fontSize: "11px", color: recalcState === "error" ? "#dc2626" : "#16a34a" }}>{recalcMsg}</span>
          )}
        </div>
      </div>

      {/* ── Filter Bar ── */}
      <div
        className="card"
        style={{
          padding: "14px 18px",
          marginBottom: "20px",
          display: "flex",
          flexWrap: "wrap",
          gap: "12px",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        {/* Date Presets */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
          <span style={{ fontSize: "11px", fontWeight: 700, color: "var(--text3)", textTransform: "uppercase", marginRight: "4px" }}>
            Period
          </span>
          {(
            [
              ["all", "All Time"],
              ["today", "Today"],
              ["7d", "7 Days"],
              ["30d", "30 Days"],
              ["custom", "Custom"],
            ] as [DatePreset, string][]
          ).map(([key, label]) => {
            const active = datePreset === key;
            return (
              <button
                key={key}
                onClick={() => setDatePreset(key)}
                style={{
                  padding: "6px 12px",
                  fontSize: "12px",
                  fontWeight: 600,
                  borderRadius: "8px",
                  border: active ? "1px solid #2563eb" : "1px solid var(--border)",
                  background: active ? "#2563eb" : "var(--white)",
                  color: active ? "#ffffff" : "var(--text)",
                  cursor: "pointer",
                }}
              >
                {label}
              </button>
            );
          })}
          {datePreset === "custom" && (
            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginLeft: "6px" }}>
              <input
                type="date"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
                style={{ ...SELECT_STYLE, minWidth: "130px" }}
                aria-label="Start date"
              />
              <span style={{ fontSize: "12px", color: "var(--text3)" }}>to</span>
              <input
                type="date"
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
                style={{ ...SELECT_STYLE, minWidth: "130px" }}
                aria-label="End date"
              />
            </div>
          )}
        </div>

        {/* Dropdown Filters */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
          <select
            value={selectedCategory}
            onChange={(e) => {
              setSelectedCategory(e.target.value);
              setSelectedFeature("");
            }}
            style={SELECT_STYLE}
            aria-label="Filter by category"
          >
            <option value="">All Categories</option>
            {(filterOpts?.categories ?? []).map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>

          <select
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
            style={SELECT_STYLE}
            aria-label="Filter by model"
          >
            <option value="">All Models</option>
            {(filterOpts?.models ?? []).map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>

          <select
            value={selectedFeature}
            onChange={(e) => setSelectedFeature(e.target.value)}
            style={SELECT_STYLE}
            aria-label="Filter by feature"
          >
            <option value="">All Features</option>
            {availableFeatures.map((f) => (
              <option key={f.feature_name} value={f.feature_name}>{f.feature_name}</option>
            ))}
          </select>

          {hasActiveFilters && (
            <button
              onClick={resetAllFilters}
              style={{
                padding: "6px 10px",
                fontSize: "12px",
                fontWeight: 600,
                borderRadius: "8px",
                border: "1px solid var(--border)",
                background: "var(--bg2)",
                color: "var(--text2)",
                cursor: "pointer",
              }}
            >
              Reset
            </button>
          )}
        </div>
      </div>

      {/* ── Summary Cards ── */}
      <div className="stats-grid" style={{ marginBottom: "20px" }}>
        <div className="stat-card">
          <div className="stat-icon amber">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
            </svg>
          </div>
          <div className="stat-val">{loadSummary ? "—" : fmtCost(summary?.total_cost_usd ?? 0)}</div>
          <div className="stat-label">{hasActiveFilters ? "Filtered Cost (USD)" : "Total Cost (USD)"}</div>
        </div>

        <div className="stat-card">
          <div className="stat-icon purple">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>
            </svg>
          </div>
          <div className="stat-val">{loadSummary ? "—" : summary?.total_calls.toLocaleString()}</div>
          <div className="stat-label">API Calls</div>
        </div>

        <div className="stat-card">
          <div className="stat-icon blue">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>
            </svg>
          </div>
          <div className="stat-val">{loadSummary ? "—" : fmtTokens(summary?.total_tokens ?? 0)}</div>
          <div className="stat-label">Total Tokens</div>
        </div>

        <div className="stat-card">
          <div className="stat-icon green">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>
            </svg>
          </div>
          <div className="stat-val">
            {loadSummary ? "—" : `${fmtTokens(summary?.total_input_tokens ?? 0)} / ${fmtTokens(summary?.total_output_tokens ?? 0)}`}
          </div>
          <div className="stat-label">Input / Output Tokens</div>
        </div>
      </div>

      {/* ── Spend by Broad Category ── */}
      <div className="card" style={{ padding: "18px 20px", marginBottom: "20px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "14px", flexWrap: "wrap", gap: "8px" }}>
          <div>
            <span className="section-title" style={{ margin: 0 }}>Cost by App Feature Category</span>
            <span style={{ fontSize: "11px", color: "var(--text3)", marginLeft: "10px" }}>
              Click any category to filter the dashboard
            </span>
          </div>
          {selectedCategory && (
            <button
              onClick={() => setSelectedCategory("")}
              style={{
                padding: "4px 10px", fontSize: "11px", fontWeight: 600,
                borderRadius: "6px", border: "1px solid var(--border)",
                background: "var(--bg2)", color: "var(--text2)", cursor: "pointer",
              }}
            >
              Showing: {selectedCategory} ✕
            </button>
          )}
        </div>

        {loadCategory ? (
          <div style={{ padding: "20px", textAlign: "center", color: "var(--text3)", fontSize: "13px" }}>Loading categories…</div>
        ) : byCategory.length === 0 ? (
          <div style={{ padding: "20px", textAlign: "center", color: "var(--text3)", fontSize: "13px" }}>No category usage recorded for this range.</div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: "12px" }}>
            {byCategory.map((cat) => {
              const color = CATEGORY_COLORS[cat.category] ?? "#64748b";
              const isSelected = selectedCategory === cat.category;
              return (
                <button
                  key={cat.category}
                  onClick={() => {
                    setSelectedCategory(isSelected ? "" : cat.category);
                    setSelectedFeature("");
                  }}
                  style={{
                    textAlign: "left",
                    padding: "14px 16px",
                    borderRadius: "10px",
                    border: isSelected ? `2px solid ${color}` : "1px solid var(--border)",
                    background: isSelected ? "var(--bg2)" : "var(--white)",
                    cursor: "pointer",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" }}>
                    <span style={{ fontSize: "13px", fontWeight: 700, color: "var(--text)", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: color, display: "inline-block" }} />
                      {cat.category}
                    </span>
                    <span style={{ fontSize: "11px", fontWeight: 600, color: "var(--text3)" }}>{cat.cost_share_pct}%</span>
                  </div>
                  <div style={{ fontSize: "18px", fontWeight: 700, color: "var(--text)", fontVariantNumeric: "tabular-nums", marginBottom: "6px" }}>
                    {fmtCost(cat.total_cost_usd)}
                  </div>
                  <div style={{ height: "5px", borderRadius: "999px", background: "var(--bg2)", overflow: "hidden", marginBottom: "8px" }}>
                    <div style={{ height: "100%", width: `${Math.min(100, Math.max(cat.cost_share_pct, cat.total_cost_usd > 0 ? 4 : 0))}%`, background: color }} />
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: "11px", color: "var(--text3)" }}>
                    <span>{cat.calls.toLocaleString()} calls</span>
                    <span>{fmtTokens(cat.total_tokens)} tokens</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* ── Date-Wise Breakdown (Chart + Table) ── */}
      <div className="card" style={{ padding: 0, overflow: "hidden", marginBottom: "20px" }}>
        <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
          <span className="section-title" style={{ margin: 0 }}>Date-Wise Usage &amp; Cost</span>
          <span style={{ fontSize: "11px", color: "var(--text3)" }}>
            {daily.length} {daily.length === 1 ? "day" : "days"} in selection
          </span>
        </div>

        {loadDaily ? (
          <div style={{ padding: "30px", textAlign: "center", color: "var(--text3)", fontSize: "13px" }}>Loading daily trend…</div>
        ) : daily.length === 0 ? (
          <div style={{ padding: "30px", textAlign: "center", color: "var(--text3)", fontSize: "13px" }}>No daily usage recorded for this filter.</div>
        ) : (
          <>
            {/* Compact visual bar chart */}
            <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--border)", overflowX: "auto" }}>
              <div style={{ display: "flex", alignItems: "flex-end", gap: "8px", minHeight: "120px", paddingTop: "12px" }}>
                {daily.slice(-30).map((d) => {
                  const pct = Math.max(4, Math.round((d.total_cost_usd / maxDailyCost) * 100));
                  return (
                    <div
                      key={d.date}
                      title={`${d.date}: ${fmtCost(d.total_cost_usd)} · ${d.calls} calls · ${fmtTokens(d.total_tokens)} tokens`}
                      style={{ flex: "1 0 28px", maxWidth: "48px", display: "flex", flexDirection: "column", alignItems: "center", gap: "6px" }}
                    >
                      <span style={{ fontSize: "10px", color: "var(--text3)", fontVariantNumeric: "tabular-nums" }}>
                        {d.total_cost_usd > 0 ? fmtCost(d.total_cost_usd) : "$0"}
                      </span>
                      <div style={{ width: "100%", height: "76px", display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
                        <div
                          style={{
                            width: "70%",
                            height: `${pct}%`,
                            borderRadius: "4px 4px 0 0",
                            background: "#2563eb",
                          }}
                        />
                      </div>
                      <span style={{ fontSize: "10px", color: "var(--text2)", whiteSpace: "nowrap" }}>
                        {d.date.slice(5)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Daily table (most recent first) */}
            <div style={{ maxHeight: "260px", overflowY: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <thead>
                  <tr style={{ background: "var(--bg2)" }}>
                    <th style={TH_STYLE}>Date (UTC)</th>
                    <th style={{ ...TH_STYLE, textAlign: "right" }}>Calls</th>
                    <th style={{ ...TH_STYLE, textAlign: "right" }}>In Tokens</th>
                    <th style={{ ...TH_STYLE, textAlign: "right" }}>Out Tokens</th>
                    <th style={{ ...TH_STYLE, textAlign: "right" }}>Total Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {[...daily].reverse().map((d) => (
                    <tr key={d.date}>
                      <td style={{ ...TD_STYLE, fontWeight: 600, fontSize: "12px" }}>{d.date}</td>
                      <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{d.calls.toLocaleString()}</td>
                      <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtTokens(d.input_tokens)}</td>
                      <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtTokens(d.output_tokens)}</td>
                      <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: 600 }}>{fmtCost(d.total_cost_usd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* ── Pricing Reference (collapsible) ── */}
      <div style={{
        marginBottom: "20px", border: "1px solid var(--border)", borderRadius: "10px",
        background: "var(--white)", overflow: "hidden",
      }}>
        <button
          onClick={() => setShowPricing((v) => !v)}
          style={{
            width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between",
            padding: "12px 20px", border: "none", background: "none", cursor: "pointer",
            fontSize: "13px", fontWeight: 600, color: "var(--text)", textAlign: "left",
          }}
        >
          <span style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <span style={{ fontSize: "15px" }}>💲</span>
            Model Pricing Reference
            <span style={{ fontSize: "11px", fontWeight: 400, color: "var(--text3)" }}>— click to {showPricing ? "hide" : "expand"}</span>
          </span>
          <span style={{ fontSize: "11px", color: "var(--text3)", transition: "transform 0.2s", transform: showPricing ? "rotate(180deg)" : "rotate(0)" }}>▼</span>
        </button>
        {showPricing && (
          <div style={{ padding: "0 20px 16px 20px" }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px" }}>
              <div style={{ border: "1px solid var(--border)", borderRadius: "8px", padding: "14px 16px" }}>
                <div style={{ fontWeight: 700, fontSize: "13px", marginBottom: "8px", display: "flex", alignItems: "center", gap: "6px" }}>
                  <span style={{ display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", background: "#2563eb" }} />
                  Gemini 3.8 Flash (Active)
                </div>
                <div style={{ fontSize: "12px", lineHeight: "1.8", color: "var(--text2)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between" }}><span>Input</span><span style={{ fontWeight: 600 }}>$0.30 /1M</span></div>
                  <div style={{ display: "flex", justifyContent: "space-between" }}><span>Output (incl. HIGH thinking)</span><span style={{ fontWeight: 600 }}>$2.50 /1M</span></div>
                  <div style={{ marginTop: "6px", fontSize: "11px", color: "var(--text3)" }}>Tracks answer + thinking tokens.</div>
                </div>
              </div>

              <div style={{ border: "1px solid var(--border)", borderRadius: "8px", padding: "14px 16px" }}>
                <div style={{ fontWeight: 700, fontSize: "13px", marginBottom: "8px", display: "flex", alignItems: "center", gap: "6px" }}>
                  <span style={{ display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", background: "#6366f1" }} />
                  Gemini Embedding 2
                </div>
                <div style={{ fontSize: "12px", lineHeight: "1.8", color: "var(--text2)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between" }}><span>Input</span><span style={{ fontWeight: 600 }}>$0.15 /1M</span></div>
                  <div style={{ display: "flex", justifyContent: "space-between" }}><span>Output</span><span style={{ fontWeight: 600 }}>$0.00 /1M</span></div>
                  <div style={{ marginTop: "6px", fontSize: "11px", color: "var(--text3)" }}>3072-dim dense vector embeddings.</div>
                </div>
              </div>

              <div style={{ border: "1px solid var(--border)", borderRadius: "8px", padding: "14px 16px" }}>
                <div style={{ fontWeight: 700, fontSize: "13px", marginBottom: "8px", display: "flex", alignItems: "center", gap: "6px" }}>
                  <span style={{ display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", background: "#d97706" }} />
                  Claude 4.5 (Drafting)
                </div>
                <div style={{ fontSize: "12px", lineHeight: "1.8", color: "var(--text2)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between" }}><span>Sonnet 4.5 (in / out)</span><span style={{ fontWeight: 600 }}>$3 / $15 /1M</span></div>
                  <div style={{ display: "flex", justifyContent: "space-between" }}><span>Opus 4.5 (in / out)</span><span style={{ fontWeight: 600 }}>$15 / $75 /1M</span></div>
                  <div style={{ marginTop: "6px", fontSize: "11px", color: "var(--text3)" }}>Used by enterprise contract drafting.</div>
                </div>
              </div>
            </div>
            <div style={{ marginTop: "10px", fontSize: "11px", color: "var(--text3)", lineHeight: "1.5" }}>
              Cost per call = (input tokens × in‑rate + output tokens × out‑rate) ÷ 1,000,000.
            </div>
          </div>
        )}
      </div>

      {/* ── Breakdown Tables (side by side) ── */}
      <div className="two-col" style={{ marginBottom: "20px" }}>
        {/* By Model */}
        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: "8px" }}>
            <span className="section-title" style={{ margin: 0 }}>By Model</span>
          </div>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ background: "var(--bg2)" }}>
                <th style={TH_STYLE}>Model</th>
                <th style={{ ...TH_STYLE, textAlign: "right" }}>Calls</th>
                <th style={{ ...TH_STYLE, textAlign: "right" }}>Tokens</th>
                <th style={{ ...TH_STYLE, textAlign: "right" }}>Cost</th>
              </tr>
            </thead>
            <tbody>
              {loadModel ? (
                <tr><td colSpan={4} style={{ padding: "30px", textAlign: "center", color: "var(--text3)" }}>Loading…</td></tr>
              ) : byModel.length === 0 ? (
                <tr><td colSpan={4} style={{ padding: "30px", textAlign: "center", color: "var(--text3)", fontSize: "13px" }}>No data yet</td></tr>
              ) : byModel.map((row) => (
                <tr key={row.model} style={{ borderBottom: "1px solid var(--border)" }}>
                  <td style={TD_STYLE}>
                    <div style={{ fontWeight: 600, fontSize: "12px" }}>{row.model}</div>
                    <div style={{ fontSize: "11px", color: "var(--text3)", textTransform: "capitalize" }}>{row.provider}</div>
                  </td>
                  <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{row.calls.toLocaleString()}</td>
                  <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtTokens(row.total_tokens)}</td>
                  <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: 600 }}>{fmtCost(row.total_cost_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* By Feature */}
        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--border)" }}>
            <span className="section-title" style={{ margin: 0 }}>By Feature</span>
          </div>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ background: "var(--bg2)" }}>
                <th style={TH_STYLE}>Feature</th>
                <th style={{ ...TH_STYLE, textAlign: "right" }}>Calls</th>
                <th style={{ ...TH_STYLE, textAlign: "right" }}>Tokens</th>
                <th style={{ ...TH_STYLE, textAlign: "right" }}>Cost</th>
              </tr>
            </thead>
            <tbody>
              {loadFeature ? (
                <tr><td colSpan={4} style={{ padding: "30px", textAlign: "center", color: "var(--text3)" }}>Loading…</td></tr>
              ) : byFeature.length === 0 ? (
                <tr><td colSpan={4} style={{ padding: "30px", textAlign: "center", color: "var(--text3)", fontSize: "13px" }}>No data yet</td></tr>
              ) : byFeature.map((row) => (
                <tr key={row.feature_name} style={{ borderBottom: "1px solid var(--border)" }}>
                  <td style={TD_STYLE}>
                    <div style={{ fontWeight: 600, fontFamily: "monospace", fontSize: "12px" }}>{row.feature_name}</div>
                    <div style={{ fontSize: "11px", color: CATEGORY_COLORS[row.category] ?? "var(--text3)", fontWeight: 600 }}>{row.category}</div>
                  </td>
                  <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{row.calls.toLocaleString()}</td>
                  <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtTokens(row.total_tokens)}</td>
                  <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: 600 }}>{fmtCost(row.total_cost_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Raw Logs Table ── */}
      <div className="card" style={{ padding: 0, overflow: "hidden", marginBottom: "20px" }}>
        <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
          <div>
            <span className="section-title" style={{ margin: 0 }}>Recent Calls</span>
            <span style={{ fontSize: "11px", color: "var(--text3)", marginLeft: "10px" }}>
              Hover ⓘ on any row for rate &amp; cost breakdown
            </span>
          </div>
          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <button
              disabled={logsPage === 1}
              onClick={() => setLogsPage((p) => Math.max(1, p - 1))}
              style={{
                padding: "4px 10px", fontSize: "12px", border: "1px solid var(--border)",
                borderRadius: "6px", background: "var(--white)", cursor: logsPage === 1 ? "not-allowed" : "pointer",
                color: logsPage === 1 ? "var(--text3)" : "var(--text)",
              }}
            >← Prev</button>
            <span style={{ fontSize: "12px", color: "var(--text3)" }}>Page {logsPage}</span>
            <button
              disabled={logs.length < 50}
              onClick={() => setLogsPage((p) => p + 1)}
              style={{
                padding: "4px 10px", fontSize: "12px", border: "1px solid var(--border)",
                borderRadius: "6px", background: "var(--white)", cursor: logs.length < 50 ? "not-allowed" : "pointer",
                color: logs.length < 50 ? "var(--text3)" : "var(--text)",
              }}
            >Next →</button>
          </div>
        </div>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ background: "var(--bg2)" }}>
              <th style={TH_STYLE}>Timestamp</th>
              <th style={TH_STYLE}>Category</th>
              <th style={TH_STYLE}>Feature</th>
              <th style={TH_STYLE}>Model</th>
              <th style={{ ...TH_STYLE, textAlign: "right" }}>In Tokens</th>
              <th style={{ ...TH_STYLE, textAlign: "right" }}>Out Tokens</th>
              <th style={{ ...TH_STYLE, textAlign: "right" }}>Cost / Call</th>
            </tr>
          </thead>
          <tbody>
            {loadLogs ? (
              <tr><td colSpan={7} style={{ padding: "40px", textAlign: "center", color: "var(--text3)" }}>Loading…</td></tr>
            ) : logs.length === 0 ? (
              <tr>
                <td colSpan={7} style={{ padding: "40px", textAlign: "center", color: "var(--text3)", fontSize: "13px" }}>
                  No LLM calls match the selected filters.
                </td>
              </tr>
            ) : logs.map((row) => (
              <tr key={row.id} style={{ borderBottom: "1px solid var(--border)" }}>
                <td style={{ ...TD_STYLE, fontSize: "12px", color: "var(--text2)", whiteSpace: "nowrap" }}>
                  {new Date(row.created_at).toLocaleString("en-US", {
                    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
                  })}
                </td>
                <td style={{ ...TD_STYLE, fontSize: "11px", fontWeight: 700, color: CATEGORY_COLORS[row.category] ?? "var(--text2)", whiteSpace: "nowrap" }}>
                  {row.category}
                </td>
                <td style={{ ...TD_STYLE, fontFamily: "monospace", fontSize: "12px" }}>{row.feature_name}</td>
                <td style={{ ...TD_STYLE, fontSize: "12px" }}>
                  <div style={{ fontWeight: 600 }}>{row.model}</div>
                  <div style={{ fontSize: "11px", color: "var(--text3)", textTransform: "capitalize" }}>{row.provider}</div>
                </td>
                <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums", fontSize: "12px" }}>{row.input_tokens.toLocaleString()}</td>
                <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums", fontSize: "12px" }}>{row.output_tokens.toLocaleString()}</td>
                <td style={{ ...TD_STYLE, textAlign: "right", fontVariantNumeric: "tabular-nums", fontSize: "12px", fontWeight: 600, position: "relative", whiteSpace: "nowrap" }}>
                  {fmtCost(row.cost_usd)}
                  <button
                    onMouseEnter={() => setTooltipRowId(row.id)}
                    onMouseLeave={() => setTooltipRowId(null)}
                    style={{
                      marginLeft: "6px", background: "none", border: "none", cursor: "pointer",
                      color: "var(--text3)", fontSize: "12px", padding: 0, lineHeight: 1,
                    }}
                    aria-label="Cost breakdown"
                  >ⓘ</button>
                  {tooltipRowId === row.id && (
                    <div style={{
                      position: "absolute", right: 0, bottom: "calc(100% + 6px)", zIndex: 50,
                      background: "var(--white)", border: "1px solid var(--border)", borderRadius: "8px",
                      padding: "12px 14px", minWidth: "230px", boxShadow: "0 4px 16px rgba(0,0,0,0.12)",
                      fontSize: "12px", textAlign: "left", lineHeight: "1.7", whiteSpace: "nowrap",
                    }}>
                      <div style={{ fontWeight: 700, marginBottom: "6px", borderBottom: "1px solid var(--border)", paddingBottom: "6px" }}>Cost breakdown</div>
                      <div style={{ display: "grid", gridTemplateColumns: "auto auto", gap: "2px 12px" }}>
                        <span style={{ color: "var(--text3)" }}>In rate</span>
                        <span style={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}>${row.input_rate_per_1m ?? "?"}/1M</span>
                        <span style={{ color: "var(--text3)" }}>Out rate</span>
                        <span style={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}>${row.output_rate_per_1m ?? "?"}/1M</span>
                        <span style={{ color: "var(--text3)" }}>In cost</span>
                        <span style={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}>{fmtCost(row.input_cost_usd ?? 0)}</span>
                        <span style={{ color: "var(--text3)" }}>Out cost</span>
                        <span style={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}>{fmtCost(row.output_cost_usd ?? 0)}</span>
                        <span style={{ fontWeight: 700 }}>Total</span>
                        <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums", textAlign: "right" }}>{fmtCost(row.cost_usd)}</span>
                      </div>
                      {row.tier_note && (
                        <div style={{ marginTop: "8px", paddingTop: "6px", borderTop: "1px solid var(--border)", fontSize: "11px", color: "var(--text3)", whiteSpace: "normal", maxWidth: "220px" }}>
                          {row.tier_note}
                        </div>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
