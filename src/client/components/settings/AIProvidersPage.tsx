import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Cpu, Loader2, PlayCircle, Square, Zap } from "lucide-react";
import { toast } from "sonner";
import { ApiError, apiPost } from "@/client/lib/api";
import { sessionFetch } from "@/client/lib/session";
import { errorMessage, useI18n } from "@/client/lib/i18n";
import { readSSE } from "@/shared/sse";
import { Button } from "@/client/components/ui/button";
import { Input } from "@/client/components/ui/input";
import { Badge } from "@/client/components/ui/badge";
import { useSettings, useUpdateSetting } from "@/client/hooks/useSettings";
import { RimeVoiceSettings } from "./RimeVoiceSettings";
import { settingTestError } from "./setting-test-error";
import {
  StatusDot,
  SectionHeader,
  SettingRow,
  PRIMARY_BUTTON,
  INPUT_CLASS,
  SELECT_CLASS,
  type SettingTestResponse,
} from "./SettingWidgets";

type Drafts = Record<string, string>;
type RelaySlot = "gemini" | "openai";
type RelayProtocol = "gemini" | "openai";

interface ModelProbeStatus {
  ok: boolean;
  latencyMs?: number;
  reason?: "ok" | "no_channel" | "timeout" | "auth" | "rate_limit" | "error";
  detail?: string;
}

interface SlotModelState {
  models: string[];
  statuses: Record<string, ModelProbeStatus>;
  verified: boolean;
  truncated?: boolean;
  progress?: { done: number; total: number } | null;
}

const SLOTS: RelaySlot[] = ["gemini", "openai"];

const ROUTES = [
  { key: "cards", label: ["词卡", "Cards"], subtitle: ["生成词义、音标和例句", "Generate meanings, pronunciation and examples"], testTarget: "cardsModel" },
  { key: "deep", label: ["深度分析", "Deep Analysis"], subtitle: ["补充意象图、近义词对比和边界测试", "Add core images, word comparisons and boundary tests"], testTarget: "deepModel" },
  { key: "utility", label: ["辅助任务", "Utility"], subtitle: ["从文本中挑词并做简短整理", "Extract words and organise short text"], testTarget: "utilityModel" },
  // No probe of its own: it is tested as a cards call on this row's slot and model.
  { key: "expressions", label: ["表达", "Expressions"], subtitle: ["表达库与对谈。留空的项沿用词卡路由", "Expressions and Conversation. Empty fields inherit the Cards route"], testTarget: "cardsModel", inherits: "cards" },
] as const;

const SLOT1_MODEL_DEFAULTS: Record<string, string> = {
  cards_model: "",
  cards_fallback_model: "",
  deep_model: "",
  deep_fallback_model: "",
  utility_model: "",
  utility_fallback_model: "",
  expressions_model: "",
  expressions_fallback_model: "",
};

const RIME_DEFAULTS: Record<string, string> = { rime_model: "coda", rime_speaker: "astra", rime_speed: "1" };

const EMPTY_SLOT_MODELS: SlotModelState = { models: [], statuses: {}, verified: false, truncated: false, progress: null };

function defaultProtocolFor(slot: RelaySlot): RelayProtocol {
  return slot;
}

function normalizeProtocol(raw: string | undefined, slot: RelaySlot): RelayProtocol {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "openai" || v === "gemini") return v;
  return defaultProtocolFor(slot);
}

/**
 * What a route runs on, as the server resolves it: its own setting, then, for
 * a route that inherits, the same setting of the route it follows.
 */
function resolveRoute(
  route: (typeof ROUTES)[number],
  get: (key: string) => string,
  protocolOf: (slot: RelaySlot) => RelayProtocol,
  generalModel?: string,
) {
  const setting = (name: string) => get(`${route.key}_${name}`) || ("inherits" in route ? get(`${route.inherits}_${name}`) : "");
  const slot = (setting("provider") || "gemini") as RelaySlot;
  const protocol = protocolOf(slot);
  const model = setting(slot === "openai" ? "openai_model" : "model")
    || (protocol === "gemini" ? (slot === "gemini" ? generalModel || "gemini-2.5-flash" : "gemini-2.5-flash") : "");
  return { slot, protocol, model };
}

function readModelList(result: unknown): {
  models: string[];
  allModels: string[];
  statuses: Record<string, ModelProbeStatus>;
  totalListed: number;
  filteredOut: number;
  verified: boolean;
  truncated: boolean;
  authAborted: boolean;
} {
  const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
  const models = Array.isArray(r.models) ? r.models.filter((m): m is string => typeof m === "string") : [];
  const allModels = Array.isArray(r.allModels) ? r.allModels.filter((m): m is string => typeof m === "string") : models;
  const rawStatuses = r.statuses && typeof r.statuses === "object" ? (r.statuses as Record<string, ModelProbeStatus>) : {};
  return {
    models,
    allModels,
    statuses: rawStatuses,
    totalListed: typeof r.totalListed === "number" ? r.totalListed : allModels.length,
    filteredOut: typeof r.filteredOut === "number" ? r.filteredOut : 0,
    verified: r.verified === true,
    truncated: r.truncated === true,
    authAborted: r.authAborted === true,
  };
}

/** Model list detected earlier in this browser session. */
function readCachedSlotModels(slot: RelaySlot, baseUrl: string, protocol: RelayProtocol, revision: string): SlotModelState {
  try {
    const cached = JSON.parse(sessionStorage.getItem(`wordloom:ai-${slot}-models`) ?? "null");
    if (!cached || cached.baseUrl !== baseUrl || cached.revision !== revision) return EMPTY_SLOT_MODELS;
    if (cached.protocol && cached.protocol !== protocol) return EMPTY_SLOT_MODELS;
    const parsed = readModelList(cached);
    return { models: parsed.allModels, statuses: parsed.statuses, verified: parsed.verified, truncated: parsed.truncated, progress: null };
  } catch {
    return EMPTY_SLOT_MODELS;
  }
}

type RouteHealth = Record<string, SettingTestResponse>;
const HEALTH_CACHE = "wordloom:ai-route-health";

function readCachedHealth(revision: string): RouteHealth {
  try {
    const saved = JSON.parse(sessionStorage.getItem(HEALTH_CACHE) ?? "null");
    if (!revision || saved?.revision !== revision) return {};
    const health: RouteHealth = {};
    for (const { key } of ROUTES) {
      const probe = saved.routes?.[key];
      if (typeof probe?.ok === "boolean") health[key] = { ok: probe.ok, latencyMs: typeof probe.latencyMs === "number" ? probe.latencyMs : undefined };
    }
    return health;
  } catch { return {}; }
}

function statusRank(status: ModelProbeStatus | undefined): number {
  if (!status) return 1;
  if (status.ok) return 0;
  if (status.reason === "timeout" || status.reason === "rate_limit") return 2;
  if (status.reason === "no_channel") return 4;
  return 3;
}

function sortSlotModels(models: string[], statuses: Record<string, ModelProbeStatus>): string[] {
  return [...new Set(models)].sort((a, b) => {
    const ra = statusRank(statuses[a]);
    const rb = statusRank(statuses[b]);
    if (ra !== rb) return ra - rb;
    if (ra === 0) {
      const la = statuses[a]?.latencyMs ?? Number.MAX_SAFE_INTEGER;
      const lb = statuses[b]?.latencyMs ?? Number.MAX_SAFE_INTEGER;
      if (la !== lb) return la - lb;
    }
    return a.localeCompare(b);
  });
}

function roleCandidates(models: string[], statuses: Record<string, ModelProbeStatus>, role: string) {
  const textModels = [...new Set(models)].filter((m) => !/tts|audio|speech/i.test(m));
  const roleScore = (m: string) => {
    if (role === "deep") return (/pro|gpt-5|reasoner|r1|claude|opus|sonnet/i.test(m) ? 20 : 0) + (/flash/i.test(m) ? -4 : 0);
    if (role === "cards") return (/flash|mini|chat|sonnet/i.test(m) ? 10 : 0) + (/pro/i.test(m) ? 2 : 0);
    if (role === "utility") return (/flash|mini|lite|haiku/i.test(m) ? 12 : 0) + (/pro/i.test(m) ? -2 : 0);
    return 0;
  };
  return textModels.sort((a, b) => {
    const ra = statusRank(statuses[a]);
    const rb = statusRank(statuses[b]);
    if (ra !== rb) return ra - rb;
    return roleScore(b) - roleScore(a) || a.localeCompare(b);
  });
}

function formatLatency(ms?: number): string {
  if (typeof ms !== "number" || Number.isNaN(ms)) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function isCustomRelayUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  return !/generativelanguage\.googleapis\.com/i.test(trimmed);
}

export function AIProvidersPage() {
  const { t } = useI18n();
  const settingsQuery = useSettings();
  const updateSetting = useUpdateSetting();
  const settings = settingsQuery.data;

  const [drafts, setDrafts] = useState<Drafts>({});
  const [baseDraft, setBaseDraft] = useState<Drafts>({});
  const [savedRevision, setSavedRevision] = useState("");
  const probeVersion = useRef(0);
  const [initialized, setInitialized] = useState(false);

  // Per-slot model lists and liveness probe states
  const [slotModels, setSlotModels] = useState<Record<RelaySlot, SlotModelState>>({
    gemini: EMPTY_SLOT_MODELS,
    openai: EMPTY_SLOT_MODELS,
  });
  const [slotBusy, setSlotBusy] = useState<Record<RelaySlot, "list" | "verify" | null>>({
    gemini: null,
    openai: null,
  });
  const [expandedSlotModels, setExpandedSlotModels] = useState<Record<RelaySlot, boolean>>({
    gemini: false,
    openai: false,
  });

  const [testingAll, setTestingAll] = useState(false);
  const [testingRoutes, setTestingRoutes] = useState<Record<string, boolean>>({});
  const verifyControllers = useRef<Record<RelaySlot, AbortController | null>>({ gemini: null, openai: null });
  const [saving, setSaving] = useState(false);
  const [manualInput, setManualInput] = useState<Record<string, boolean>>({});
  const [showAllCandidates, setShowAllCandidates] = useState<Record<string, boolean>>({});
  const [routeHealth, setRouteHealth] = useState<RouteHealth>({});

  // Seed drafts from saved settings once, on the first render they are available.
  if (settings && !initialized) {
    const geminiProto = normalizeProtocol(settings.gemini_protocol, "gemini");
    const openaiProto = normalizeProtocol(settings.openai_protocol, "openai");
    const d: Drafts = {
      gemini_name: settings.gemini_name ?? "",
      gemini_protocol: geminiProto,
      gemini_api_key: "",
      gemini_base_url: settings.gemini_base_url ?? "",
      openai_name: settings.openai_name ?? "",
      openai_protocol: openaiProto,
      openai_api_key: "",
      openai_base_url: settings.openai_base_url ?? "",
      rime_api_key: "",
      ...Object.fromEntries(Object.entries(RIME_DEFAULTS).map(([key, value]) => [key, settings[key] || value])),
    };
    for (const r of ROUTES) {
      d[`${r.key}_provider`] = settings[`${r.key}_provider`] ?? ("inherits" in r ? "" : "gemini");
    }
    for (const [k, v] of Object.entries(SLOT1_MODEL_DEFAULTS)) {
      d[k] = settings[k] ?? v;
    }
    for (const r of ROUTES) {
      d[`${r.key}_openai_model`] = settings[`${r.key}_openai_model`] ?? "";
      if (!("once" in r)) d[`${r.key}_openai_fallback_model`] = settings[`${r.key}_openai_fallback_model`] ?? "";
    }
    const rev = settings._revision ?? "";
    setBaseDraft(d);
    setSlotModels({
      gemini: readCachedSlotModels("gemini", d.gemini_base_url, geminiProto, rev),
      openai: readCachedSlotModels("openai", d.openai_base_url, openaiProto, rev),
    });
    setRouteHealth(readCachedHealth(rev));
    setSavedRevision(rev);
    setDrafts(d);
    setInitialized(true);
  }

  useEffect(() => {
    if (!savedRevision || settings?._revision !== savedRevision || !Object.keys(routeHealth).length) return;
    if (Object.entries(drafts).some(([key, value]) => value !== baseDraft[key])) return;
    const routes = Object.fromEntries(Object.entries(routeHealth).map(([key, { ok, latencyMs }]) => [key, { ok, latencyMs }]));
    try { sessionStorage.setItem(HEALTH_CACHE, JSON.stringify({ revision: savedRevision, routes })); } catch { /* storage unavailable */ }
  }, [baseDraft, drafts, routeHealth, savedRevision, settings?._revision]);

  const draftValue = useCallback((key: string) => drafts[key] ?? "", [drafts]);
  const protocolOf = useCallback(
    (slot: RelaySlot): RelayProtocol => normalizeProtocol(drafts[`${slot}_protocol`], slot),
    [drafts],
  );

  const relayName = useCallback(
    (slot: RelaySlot, withDefaultIndex = true) => {
      const custom = (drafts[`${slot}_name`] ?? "").trim();
      const base = slot === "gemini" ? t("中转站 1", "Relay 1") : t("中转站 2", "Relay 2");
      if (!custom) return base;
      return withDefaultIndex ? `${base} · ${custom}` : custom;
    },
    [drafts, t],
  );

  const setDraft = useCallback((key: string, value: string) => {
    const isCosmeticOrRime = key.endsWith("_name") || key.startsWith("rime_");
    if (!isCosmeticOrRime) {
      probeVersion.current++;
      setRouteHealth({});
    }
    if (key === "gemini_base_url" || key === "gemini_api_key" || key === "gemini_protocol") {
      verifyControllers.current.gemini?.abort();
      verifyControllers.current.gemini = null;
      setSlotModels((prev) => ({ ...prev, gemini: EMPTY_SLOT_MODELS }));
    }
    if (key === "openai_base_url" || key === "openai_api_key" || key === "openai_protocol") {
      verifyControllers.current.openai?.abort();
      verifyControllers.current.openai = null;
      setSlotModels((prev) => ({ ...prev, openai: EMPTY_SLOT_MODELS }));
    }
    setDrafts((prev) => ({ ...prev, [key]: value }));
  }, []);

  useEffect(() => {
    const ctrls = verifyControllers.current;
    return () => {
      ctrls.gemini?.abort();
      ctrls.openai?.abort();
    };
  }, []);

  const hasSavedKey = useCallback(
    (slot: RelaySlot) => settings?.[`${slot}_api_key`] === "configured",
    [settings],
  );
  const hasRimeKey = settings?.rime_api_key === "configured";

  const stopVerify = useCallback((slot: RelaySlot) => {
    verifyControllers.current[slot]?.abort();
    verifyControllers.current[slot] = null;
  }, []);

  // --- Fetch model list (fast) or SSE first-token liveness verification ---
  const probeSlotModels = useCallback(
    async (slot: RelaySlot, verify: boolean) => {
      const version = probeVersion.current;
      const protocol = protocolOf(slot);
      const baseUrl = draftValue(`${slot}_base_url`);
      const apiKey = (drafts[`${slot}_api_key`] ?? "").trim();
      const existingModels = slotModels[slot].models;

      // Pin currently selected models on this slot so large relays always test them first.
      const priorityModels = [
        ...new Set(
          ROUTES.flatMap((route) => {
            const resolved = resolveRoute(route, draftValue, protocolOf, settings?.general_model);
            if (resolved.slot !== slot) return [];
            const fallback = "once" in route ? "" : draftValue(slot === "openai" ? `${route.key}_openai_fallback_model` : `${route.key}_fallback_model`);
            return [resolved.model, fallback].filter(Boolean);
          }),
        ),
      ];

      verifyControllers.current[slot]?.abort();
      const controller = new AbortController();
      verifyControllers.current[slot] = controller;

      setSlotBusy((prev) => ({ ...prev, [slot]: verify ? "verify" : "list" }));
      try {
        const payload: Record<string, unknown> = {
          target: protocol === "openai" ? "openaiListModels" : "listModels",
          slot,
          protocol,
          baseUrl,
          verify,
        };
        if (apiKey) payload.apiKey = apiKey;
        if (verify && existingModels.length > 0) {
          payload.models = existingModels.slice(0, 500);
        }
        if (verify && priorityModels.length > 0) {
          payload.priorityModels = priorityModels.slice(0, 20);
        }

        const persistCache = (state: SlotModelState) => {
          if (apiKey || baseUrl !== baseDraft[`${slot}_base_url`] || protocol !== baseDraft[`${slot}_protocol`]) return;
          try {
            sessionStorage.setItem(
              `wordloom:ai-${slot}-models`,
              JSON.stringify({
                models: state.models,
                allModels: state.models,
                statuses: state.statuses,
                verified: state.verified,
                truncated: state.truncated ?? false,
                baseUrl,
                protocol,
                revision: savedRevision,
              }),
            );
          } catch { /* storage unavailable */ }
        };

        // Stream liveness probes over SSE so nginx's 60s timeout never cuts off
        // a large relay and results light up model by model.
        if (verify) {
          const httpRes = await sessionFetch("/api/settings/test", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream, application/json",
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
          if (!httpRes.ok) {
            const text = await httpRes.text().catch(() => "");
            throw new ApiError(text || `Request failed: ${httpRes.status}`, httpRes.status);
          }
          const contentType = httpRes.headers.get("content-type") ?? "";
          if (contentType.includes("text/event-stream") && httpRes.body) {
            let fullModels = existingModels;
            let liveStatuses: Record<string, ModelProbeStatus> = {};
            let totalToProbe = 0;
            let doneCount = 0;
            let truncated = false;
            let authAborted = false;
            let finalRes: SettingTestResponse | null = null;

            for await (const frame of readSSE(httpRes.body)) {
              if (version !== probeVersion.current || controller.signal.aborted) break;
              let packet: Record<string, unknown>;
              try {
                packet = JSON.parse(frame.data) as Record<string, unknown>;
              } catch {
                continue;
              }
              if (frame.event === "init") {
                const initModels = Array.isArray(packet.allModels)
                  ? packet.allModels.filter((m): m is string => typeof m === "string")
                  : [];
                fullModels = [...new Set([...existingModels, ...initModels])];
                totalToProbe = Array.isArray(packet.toProbe) ? packet.toProbe.length : 0;
                truncated = packet.truncated === true;
                liveStatuses = {};
                doneCount = 0;
                setSlotModels((prev) => ({
                  ...prev,
                  [slot]: {
                    models: fullModels,
                    statuses: {},
                    verified: true,
                    truncated,
                    progress: totalToProbe > 0 ? { done: 0, total: totalToProbe } : null,
                  },
                }));
              } else if (frame.event === "probe" && typeof packet.model === "string" && packet.status && typeof packet.status === "object") {
                const st = packet.status as ModelProbeStatus;
                liveStatuses = { ...liveStatuses, [packet.model]: st };
                doneCount += 1;
                setSlotModels((prev) => ({
                  ...prev,
                  [slot]: {
                    models: fullModels.length ? fullModels : prev[slot].models,
                    statuses: { ...prev[slot].statuses, [packet.model as string]: st },
                    verified: true,
                    truncated,
                    progress: totalToProbe > 0 ? { done: doneCount, total: totalToProbe } : null,
                  },
                }));
              } else if (frame.event === "done") {
                finalRes = packet as SettingTestResponse;
              }
            }

            if (version !== probeVersion.current) return;
            const label = relayName(slot);

            if (finalRes && !finalRes.ok) {
              toast.error(t(`${label} 测活失败：${settingTestError(finalRes)}`, `${label} failed: ${settingTestError(finalRes)}`));
              return;
            }

            const parsed = finalRes ? readModelList(finalRes.result) : null;
            const mergedModels = [...new Set([...existingModels, ...(parsed?.allModels ?? fullModels)])];
            const mergedStatuses = { ...liveStatuses, ...(parsed?.statuses ?? {}) };
            truncated = parsed?.truncated ?? truncated;
            authAborted = parsed?.authAborted ?? false;
            const nextState: SlotModelState = {
              models: mergedModels,
              statuses: mergedStatuses,
              verified: true,
              truncated,
              progress: null,
            };
            setSlotModels((prev) => ({ ...prev, [slot]: nextState }));
            persistCache(nextState);

            const probedCount = Object.keys(mergedStatuses).length;
            const verifiedCount = Object.values(mergedStatuses).filter((s) => s.ok).length;
            if (authAborted) {
              toast.error(t(`${label}：密钥鉴权失败，已中止剩余模型测活`, `${label}: authentication failed — stopped remaining probes`));
            } else if (verifiedCount > 0) {
              toast.success(
                t(
                  `${label}：流式测活完成，${verifiedCount} / ${probedCount} 个模型可用${mergedModels.length > probedCount ? `（共 ${mergedModels.length} 个均保留可选）` : ""}`,
                  `${label}: ${verifiedCount} of ${probedCount} tested models live${mergedModels.length > probedCount ? ` (${mergedModels.length} kept selectable)` : ""}`,
                ),
              );
            } else {
              toast.error(
                probedCount > 0
                  ? t(`${label}：测试了 ${probedCount} 个模型均未返回首包，可检查协议或密钥`, `${label}: none of ${probedCount} tested models returned a first token`)
                  : t(`${label}：没有可测试的模型`, `${label}: no models to test`),
              );
            }
            return;
          }

          // Fallback: server/mock returned plain JSON for verify: true
          const res = (await httpRes.json()) as SettingTestResponse;
          if (version !== probeVersion.current) return;
          const label = relayName(slot);
          if (!res.ok) {
            toast.error(t(`${label} 拉取失败：${settingTestError(res)}`, `${label} failed: ${settingTestError(res)}`));
            return;
          }
          const parsed = readModelList(res.result);
          const mergedModels = [...new Set([...existingModels, ...parsed.allModels])];
          const nextState: SlotModelState = {
            models: mergedModels,
            statuses: parsed.statuses,
            verified: true,
            truncated: parsed.truncated,
            progress: null,
          };
          setSlotModels((prev) => ({ ...prev, [slot]: nextState }));
          persistCache(nextState);
          const verifiedCount = parsed.models.length;
          const probedCount = Object.keys(parsed.statuses).length;
          if (parsed.authAborted) {
            toast.error(t(`${label}：密钥鉴权失败，已中止剩余模型测活`, `${label}: authentication failed — stopped remaining probes`));
          } else if (verifiedCount > 0) {
            toast.success(
              t(
                `${label}：流式测活完成，${verifiedCount} / ${probedCount} 个模型可用（全部 ${mergedModels.length} 个均保留可选）`,
                `${label}: ${verifiedCount} of ${probedCount} tested models live (${mergedModels.length} kept selectable)`,
              ),
            );
          } else {
            toast.error(
              probedCount > 0
                ? t(`${label}：测试了 ${probedCount} 个模型均未返回首包，可检查协议或密钥`, `${label}: none of ${probedCount} tested models returned a first token`)
                : t(`${label}：没有可测试的模型`, `${label}: no models to test`),
            );
          }
          return;
        }

        const res = await apiPost<SettingTestResponse>("/api/settings/test", payload);
        if (version !== probeVersion.current) return;
        const label = relayName(slot);
        if (!res.ok) {
          toast.error(t(`${label} 拉取失败：${settingTestError(res)}`, `${label} failed: ${settingTestError(res)}`));
          return;
        }
        const parsed = readModelList(res.result);
        const nextState: SlotModelState = {
          models: parsed.allModels,
          statuses: {},
          verified: false,
          truncated: false,
          progress: null,
        };
        setSlotModels((prev) => ({ ...prev, [slot]: nextState }));
        persistCache(nextState);

        if (parsed.allModels.length > 0) {
          const count = parsed.allModels.length;
          toast.success(
            parsed.filteredOut > 0
              ? t(`${label}：已拉取 ${count} 个对话模型（已过滤 ${parsed.filteredOut} 个非对话模型）`, `${label}: loaded ${count} chat ${count === 1 ? "model" : "models"} (${parsed.filteredOut} non-chat filtered)`)
              : t(`${label}：已拉取 ${count} 个模型`, `${label}: loaded ${count} ${count === 1 ? "model" : "models"}`),
          );
        } else {
          toast.error(t(`${label}：已连接，但没有返回对话模型`, `${label}: connected, no chat models returned`));
        }
      } catch (e) {
        if (controller.signal.aborted) {
          setSlotModels((prev) => ({ ...prev, [slot]: { ...prev[slot], progress: null } }));
          return;
        }
        toast.error(errorMessage(e));
      } finally {
        if (verifyControllers.current[slot] === controller) {
          verifyControllers.current[slot] = null;
        }
        setSlotBusy((prev) => ({ ...prev, [slot]: null }));
      }
    },
    [baseDraft, draftValue, drafts, protocolOf, relayName, savedRevision, settings?.general_model, slotModels, t],
  );

  // --- Per-route test ---
  const testRoute = useCallback(async (routeKey: string, target: string, model: string, slot: RelaySlot) => {
    const version = probeVersion.current;
    const protocol = protocolOf(slot);
    setTestingRoutes((prev) => ({ ...prev, [routeKey]: true }));
    try {
      const payload: Record<string, unknown> = {
        target,
        model,
        provider: slot,
        slot,
        protocol,
        baseUrl: draftValue(`${slot}_base_url`),
      };
      const apiKey = (drafts[`${slot}_api_key`] ?? "").trim();
      if (apiKey) payload.apiKey = apiKey;

      const res = await apiPost<SettingTestResponse>("/api/settings/test", payload);
      if (version !== probeVersion.current) return;
      setRouteHealth((prev) => ({ ...prev, [routeKey]: res }));
      const route = ROUTES.find((item) => item.key === routeKey);
      const label = route ? t(route.label[0], route.label[1]) : routeKey;
      toast[res.ok ? "success" : "error"](
        res.ok
          ? t(`${label}：${model} 已通过 ${res.latencyMs ?? ""}ms`, `${label}: ${model} OK ${res.latencyMs ?? ""}ms`)
          : t(`${label} 测试失败：${settingTestError(res)}`, `${label} test failed: ${settingTestError(res)}`),
      );
    } catch (e) {
      const fail: SettingTestResponse = {
        ok: false,
        error: {
          message: e instanceof Error ? e.message : "",
          ...(e instanceof ApiError ? { status: e.status, code: e.code } : {}),
        },
      };
      if (version !== probeVersion.current) return;
      setRouteHealth((prev) => ({ ...prev, [routeKey]: fail }));
      toast.error(errorMessage(e));
    } finally {
      setTestingRoutes((prev) => ({ ...prev, [routeKey]: false }));
    }
  }, [draftValue, drafts, protocolOf, t]);

  const testAllRoutes = useCallback(async () => {
    setTestingAll(true);
    try {
      await Promise.allSettled(ROUTES.map((route) => {
        const { slot, model } = resolveRoute(route, draftValue, protocolOf, settings?.general_model);
        if (!model) return Promise.resolve();
        return testRoute(route.key, route.testTarget, model, slot);
      }));
    } finally {
      setTestingAll(false);
    }
  }, [draftValue, protocolOf, settings, testRoute]);

  // --- Save all ---
  const saveAll = useCallback(async () => {
    setSaving(true);
    try {
      const changes = Object.entries(drafts)
        .filter(([key, value]) => value !== baseDraft[key] && (!key.endsWith("_api_key") || value.trim()))
        .map(([key, value]) => ({ key, value: value.trim() }));
      if (changes.length) {
        const result = await updateSetting.mutateAsync({ changes, expectedRevision: savedRevision });
        probeVersion.current++;
        setRouteHealth({});
        setSavedRevision(result.revision);
        const clean: Drafts = { ...drafts, gemini_api_key: "", openai_api_key: "", rime_api_key: "" };
        setBaseDraft(clean);
        setDrafts((current) => ({
          ...current,
          ...Object.fromEntries(
            Object.keys(clean)
              .filter((key) => current[key] === drafts[key])
              .map((key) => [key, clean[key]]),
          ),
        }));
      }
      toast.success(t("AI 配置已保存", "AI provider settings saved"));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }, [drafts, baseDraft, savedRevision, updateSetting, t]);

  // --- Model picker ---
  const modelField = (
    key: string,
    label: string,
    placeholder: string,
    candidates: string[],
    statuses: Record<string, ModelProbeStatus>,
    helper?: string,
    allowEmpty = false,
  ) => {
    const current = draftValue(key);
    const isManual = manualInput[key] ?? false;
    const hasDetected = candidates.length > 0;

    const options = [...candidates];
    if (current && !options.includes(current)) options.push(current);

    const showAll = showAllCandidates[key] ?? false;
    const maxVisible = 10;
    let visibleOptions = options;
    if (!showAll && options.length > maxVisible) {
      visibleOptions = options.slice(0, maxVisible);
      if (current && !visibleOptions.includes(current)) visibleOptions.push(current);
    }
    const hiddenCount = Math.max(0, options.length - visibleOptions.length);

    const formatOptionLabel = (m: string) => {
      const st = statuses[m];
      if (!st) return m;
      if (st.ok) return `✓ ${m}${st.latencyMs ? ` (${formatLatency(st.latencyMs)})` : ""}`;
      if (st.reason === "no_channel") return `${m} [${t("无渠道", "no channel")}]`;
      if (st.reason === "timeout") return `${m} [${t("超时", "timeout")}]`;
      return `${m} [${t("异常", "error")}]`;
    };

    if (!hasDetected || isManual) {
      return (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div className="text-[13px] font-medium text-foreground">{label}</div>
            {hasDetected && (
              <button type="button" onClick={() => setManualInput((p) => ({ ...p, [key]: false }))} className="min-h-11 rounded-md px-2 text-sm text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                {t("从列表选择", "Pick from list")}
              </button>
            )}
          </div>
          <Input
            aria-label={label}
            value={current}
            onChange={(e) => setDraft(key, e.target.value)}
            placeholder={placeholder}
            className={`${INPUT_CLASS} font-mono text-sm`}
          />
          {helper && <div className="text-[11px] text-muted-foreground/60">{helper}</div>}
        </div>
      );
    }

    return (
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[13px] font-medium text-foreground">{label}</div>
          <div className="flex items-center gap-2">
            {hiddenCount > 0 && (
              <button type="button" onClick={() => setShowAllCandidates((p) => ({ ...p, [key]: !showAll }))} className="min-h-11 rounded-md px-2 text-sm text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                {showAll ? t("收起", "Show less") : t(`显示全部（另有 ${hiddenCount} 项）`, `Show all (+${hiddenCount})`)}
              </button>
            )}
            <button type="button" onClick={() => setManualInput((p) => ({ ...p, [key]: true }))} className="min-h-11 rounded-md px-2 text-sm text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring">
              {t("手动输入", "Type manually")}
            </button>
          </div>
        </div>
        <select aria-label={label} className={`${SELECT_CLASS} font-mono`} value={current} onChange={(e) => setDraft(key, e.target.value)}>
          {allowEmpty && <option value="">{t("沿用默认设置", "Inherit default")}</option>}
          {visibleOptions.map((m) => (<option key={m} value={m}>{formatOptionLabel(m)}</option>))}
        </select>
        {helper && <div className="text-[11px] text-muted-foreground/60">{helper}</div>}
      </div>
    );
  };

  // --- Computed ---
  const isDirty = useMemo(() => {
    if (!initialized || !settings) return false;
    return Object.entries(drafts).some(([key, value]) => value !== baseDraft[key]);
  }, [initialized, settings, drafts, baseDraft]);

  if (settingsQuery.isLoading && !initialized) {
    return (
      <div className="flex items-center justify-center p-12" role="status" aria-label={t("正在加载 AI 配置", "Loading AI settings")}>
        <Loader2 aria-hidden className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (settingsQuery.error) {
    return <div className="p-6 text-destructive" role="alert">{t("配置加载失败", "Failed to load settings")}: {errorMessage(settingsQuery.error)}</div>;
  }

  const getRouteModelKey = (routeKey: string, slot: RelaySlot, suffix: string) =>
    slot === "openai" ? `${routeKey}_openai_${suffix}` : `${routeKey}_${suffix}`;

  const renderSlotSection = (slot: RelaySlot) => {
    const proto = protocolOf(slot);
    const hasKey = hasSavedKey(slot);
    const baseUrl = draftValue(`${slot}_base_url`);
    const slotState = slotModels[slot];
    const sorted = sortSlotModels(slotState.models, slotState.statuses);
    const verifiedCount = sorted.filter((m) => slotState.statuses[m]?.ok).length;
    const busy = slotBusy[slot];
    const expanded = expandedSlotModels[slot];
    const shown = expanded ? sorted : sorted.slice(0, 18);
    const showRelayProtocolHint = proto === "gemini" && isCustomRelayUrl(baseUrl);
    const slotTitle = relayName(slot);

    const modelsSummary = slotState.progress
      ? t(`正在测活 ${slotState.progress.done} / ${slotState.progress.total}…`, `Checking ${slotState.progress.done} / ${slotState.progress.total}…`)
      : slotState.verified && Object.keys(slotState.statuses).length > 0
        ? t(
            `${verifiedCount} / ${Object.keys(slotState.statuses).length} 可用${sorted.length > Object.keys(slotState.statuses).length ? `（共 ${sorted.length} 个）` : ""}`,
            `${verifiedCount} / ${Object.keys(slotState.statuses).length} live${sorted.length > Object.keys(slotState.statuses).length ? ` (${sorted.length} total)` : ""}`,
          )
        : t(`已拉取 ${sorted.length} 个`, `${sorted.length} detected`);

    const protocolLabel = proto === "openai"
      ? t("OpenAI 兼容", "OpenAI-compatible")
      : t("Gemini 原生", "Gemini Native");

    return (
      <div key={slot}>
        <SectionHeader>{slotTitle}</SectionHeader>

        <SettingRow
          title={t("名称", "Alias")}
          subtitle={t("可选，便于在路由里区分两个中转站", "Optional label to tell your two relays apart")}
          value={draftValue(`${slot}_name`) || t("未命名", "Unnamed")}
        >
          <Input
            aria-label={`${slotTitle} ${t("名称", "Alias")}`}
            value={draftValue(`${slot}_name`)}
            onChange={(e) => setDraft(`${slot}_name`, e.target.value)}
            placeholder={slot === "gemini" ? t("例如：主中转站 / Google 官方", "e.g. Primary Relay / Google Official") : t("例如：备用中转站 / DeepSeek", "e.g. Secondary Relay / DeepSeek")}
            className={INPUT_CLASS}
          />
        </SettingRow>

        <SettingRow
          title={t("接口协议", "Protocol")}
          subtitle={t("聚合中转站建议选 OpenAI 兼容；Google 官方选 Gemini 原生", "Use OpenAI-compatible for relays; Gemini Native for Google official")}
          value={protocolLabel}
          defaultOpen={showRelayProtocolHint}
        >
          <div className="space-y-2">
            <select
              aria-label={`${slotTitle} ${t("接口协议", "Protocol")}`}
              className={SELECT_CLASS}
              value={proto}
              onChange={(e) => setDraft(`${slot}_protocol`, e.target.value)}
            >
              <option value="openai">{t("OpenAI 兼容（推荐，聚合中转站通用）", "OpenAI-compatible (recommended for relays)")}</option>
              <option value="gemini">{t("Gemini 原生（Google 官方 / 纯 Gemini 端点）", "Gemini Native (Google official / Gemini-only)")}</option>
            </select>
            {showRelayProtocolHint && (
              <p className="text-[11px] leading-relaxed text-amber-700 dark:text-amber-400">
                {t(
                  "检测到你填了中转站地址。大多数中转站对 OpenAI 兼容协议支持最全（支持全部模型与流式输出），切换后点击下方「拉取模型」即可使用原有密钥测试。",
                  "Custom relay detected. Most relays expose more models and cleaner streaming via OpenAI-compatible protocol — switch and click Fetch Models to test with your saved key.",
                )}
              </p>
            )}
          </div>
        </SettingRow>

        <SettingRow
          title={t("API 密钥", "API Key")}
          subtitle={t("留空保留已保存的密钥", "Leave empty to keep the saved key")}
          right={<Badge variant={hasKey ? "outline" : "destructive"} className="rounded-md text-[10px]">{hasKey ? t("已保存", "Saved") : t("未设置", "Missing")}</Badge>}
          defaultOpen={!hasKey}
        >
          <Input
            type="password"
            aria-label={`${slotTitle} ${t("API 密钥", "API Key")}`}
            placeholder={hasKey ? t("已保存，输入以替换", "Saved, type to replace") : t("输入中转站或官方 API 密钥", "Enter relay or official API key")}
            value={drafts[`${slot}_api_key`] ?? ""}
            onChange={(e) => setDraft(`${slot}_api_key`, e.target.value)}
            className={INPUT_CLASS}
          />
        </SettingRow>

        <SettingRow
          title={t("基础地址", "Base URL")}
          subtitle={
            proto === "gemini"
              ? t("Google 官方留空；中转站填根地址", "Leave empty for Google official; enter a relay root URL")
              : t("填中转站根地址，例如 https://api.deepseek.com 或 https://xxx/v1", "Enter relay root URL, e.g. https://api.deepseek.com or https://xxx/v1")
          }
          value={baseUrl || (proto === "gemini" ? t("官方 API", "official") : t("未设置", "(not set)"))}
          defaultOpen={proto === "openai" && !baseUrl}
        >
          <Input
            aria-label={`${slotTitle} ${t("基础地址", "Base URL")}`}
            value={baseUrl}
            onChange={(e) => setDraft(`${slot}_base_url`, e.target.value)}
            placeholder={proto === "gemini" ? t("留空使用 Google 官方 API", "Leave empty for Google official API") : "https://api.deepseek.com"}
            className={`${INPUT_CLASS} font-mono text-sm`}
          />
        </SettingRow>

        <SettingRow title={t("模型列表", "Models")} value={modelsSummary}>
          <div className="space-y-2.5">
            {sorted.length > 0 ? (
              <>
                <div className="flex flex-wrap gap-1.5">
                  {shown.map((m) => {
                    const st = slotState.statuses[m];
                    const tone = !st
                      ? "border-border/60 bg-background/80 text-muted-foreground"
                      : st.ok
                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : st.reason === "no_channel"
                          ? "border-border/40 bg-muted/40 text-muted-foreground/60 line-through"
                          : st.reason === "timeout"
                            ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                            : "border-destructive/40 bg-destructive/10 text-destructive";
                    const tag = !st
                      ? null
                      : st.ok
                        ? formatLatency(st.latencyMs)
                        : st.reason === "no_channel"
                          ? t("无渠道", "no channel")
                          : st.reason === "timeout"
                            ? t("超时", "timeout")
                            : st.reason === "rate_limit"
                              ? t("限流", "rate limit")
                              : t("异常", "error");
                    return (
                      <span
                        key={m}
                        title={st?.detail || m}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] ${tone}`}
                      >
                        {st?.ok && <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />}
                        <span>{m}</span>
                        {tag && <span className="font-sans text-[10px] opacity-80">{tag}</span>}
                      </span>
                    );
                  })}
                </div>
                {sorted.length > 18 && (
                  <button
                    type="button"
                    onClick={() => setExpandedSlotModels((prev) => ({ ...prev, [slot]: !prev[slot] }))}
                    className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                  >
                    {expanded
                      ? t("收起模型列表", "Show fewer models")
                      : t(`展开全部 ${sorted.length} 个模型`, `Show all ${sorted.length} models`)}
                  </button>
                )}
              </>
            ) : (
              <div className="text-[11px] text-muted-foreground/60">
                {t("点击「拉取模型」获取该中转站全部对话模型；可选再点「流式测活」标出哪些渠道当前畅通。", "Click Fetch Models to load all chat models, then optionally run Stream Check to annotate live channels.")}
              </div>
            )}
          </div>
        </SettingRow>

        <div className="flex flex-wrap gap-2 py-3">
          <Button size="sm" variant="outline" onClick={() => probeSlotModels(slot, false)} disabled={busy !== null}>
            {busy === "list" ? <Loader2 className="size-3.5 animate-spin" /> : <Cpu className="size-3.5" />}
            {busy === "list" ? t("正在拉取…", "Fetching…") : t("拉取模型", "Fetch Models")}
          </Button>
          {busy === "verify" ? (
            <Button size="sm" variant="outline" onClick={() => stopVerify(slot)}>
              <Square className="size-3.5" />
              {slotState.progress
                ? t(`停止测活 (${slotState.progress.done}/${slotState.progress.total})`, `Stop (${slotState.progress.done}/${slotState.progress.total})`)
                : t("停止测活", "Stop Check")}
            </Button>
          ) : (
            <Button size="sm" variant="outline" onClick={() => probeSlotModels(slot, true)} disabled={busy !== null}>
              <Activity className="size-3.5" />
              {t("流式测活", "Stream Check")}
            </Button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="mx-auto max-w-2xl px-4 pt-6 pb-24 md:px-6">
      <h1 className="text-2xl font-semibold text-foreground">{t("AI 配置", "AI Providers")}</h1>

      {SLOTS.map(renderSlotSection)}

      {/* ══════════ MODEL ROUTING ══════════ */}
      <SectionHeader>{t("模型路由", "Model Routing")}</SectionHeader>

      <div className="flex flex-wrap gap-2 py-2 mb-1">
        <Button size="sm" variant="outline" onClick={testAllRoutes} disabled={testingAll}>
          {testingAll ? <Loader2 className="size-3.5 animate-spin" /> : <PlayCircle className="size-3.5" />}
          {testingAll ? t("正在测试…", "Testing…") : t("测试全部路由", "Test All Routes")}
        </Button>
      </div>

      {ROUTES.map((route) => {
        const follows = "inherits" in route;
        const { slot, protocol, model } = resolveRoute(route, draftValue, protocolOf, settings?.general_model);
        const currentSlotState = slotModels[slot];
        const candidates = roleCandidates(
          currentSlotState.models,
          currentSlotState.statuses,
          follows ? route.inherits : route.key,
        );
        const primaryKey = getRouteModelKey(route.key, slot, "model");
        const fallbackKey = getRouteModelKey(route.key, slot, "fallback_model");
        const runtimeModel = model || t("未设置", "(not set)");
        const health = (settings?._revision ?? "") === savedRevision ? routeHealth[route.key] : undefined;
        const healthLabel = health
          ? health.ok
            ? `${health.latencyMs ?? ""}ms`
            : settingTestError(health).slice(0, 40)
          : null;
        const badgeLabel = relayName(slot, false);

        return (
          <SettingRow
            key={route.key}
            stackOnMobile
            title={t(route.label[0], route.label[1])}
            subtitle={t(route.subtitle[0], route.subtitle[1])}
            right={
              <div className="flex min-w-0 max-w-full items-center gap-2">
                <button
                  type="button"
                  title={t(`测试${route.label[0]}`, `Test ${route.label[1]}`)}
                  disabled={!model || Boolean(testingRoutes[route.key]) || testingAll}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    testRoute(route.key, route.testTarget, model, slot);
                  }}
                  className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 transition-colors focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {testingRoutes[route.key] ? <Loader2 className="size-3 animate-spin" /> : <Zap className="size-3" />}
                </button>
                <StatusDot res={health} />
                {healthLabel && (
                  <span className={`text-[10px] max-w-[120px] truncate ${health?.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>
                    {healthLabel}
                  </span>
                )}
                <Badge variant="outline" className="rounded-md text-[10px]">{badgeLabel}</Badge>
                <span className="min-w-0 max-w-[220px] truncate text-[12px] text-muted-foreground" title={runtimeModel}>{runtimeModel}</span>
              </div>
            }
          >
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="text-[13px] font-medium text-foreground">{t("中转站", "Relay")}</div>
                <select
                  className={SELECT_CLASS}
                  aria-label={t(`${route.label[0]}中转站`, `${route.label[1]} Provider`)}
                  value={follows ? draftValue(`${route.key}_provider`) : slot}
                  onChange={(e) => setDraft(`${route.key}_provider`, e.target.value)}
                >
                  {follows && <option value="">{t("沿用词卡", "Inherit Cards")}</option>}
                  {SLOTS.map((s) => (
                    <option key={s} value={s}>
                      {relayName(s)} ({protocolOf(s) === "openai" ? "OpenAI" : "Gemini"})
                    </option>
                  ))}
                </select>
              </div>
              {modelField(
                primaryKey,
                t("主模型", "Primary Model"),
                (slot === "gemini" && protocol === "gemini") || follows
                  ? t("留空沿用默认设置", "Leave empty to inherit")
                  : t("例如 deepseek-chat", "e.g. deepseek-chat"),
                candidates,
                currentSlotState.statuses,
                undefined,
                (slot === "gemini" && protocol === "gemini") || follows,
              )}
              {modelField(
                fallbackKey,
                t("后备模型", "Fallback Model"),
                follows ? t("留空沿用词卡后备模型", "Leave empty to inherit Cards fallback") : t("可选", "Optional"),
                candidates,
                currentSlotState.statuses,
                t("主模型失败或超时后自动切换。", "Used automatically when the primary model fails or times out."),
                true,
              )}
            </div>
          </SettingRow>
        );
      })}

      <SectionHeader>{t("Rime 朗读", "Rime Speech")}</SectionHeader>
      <SettingRow
        title={t("API 密钥", "API Key")} subtitle={t("用于音色试听和对谈朗读。留空可沿用已保存的密钥。", "Used for voice previews and conversation audio. Leave empty to use the saved key.")}
        right={<Badge variant={hasRimeKey ? "outline" : "destructive"} className="rounded-md text-[10px]">{hasRimeKey ? t("已保存", "Saved") : t("未设置", "Missing")}</Badge>}
        defaultOpen={!hasRimeKey}
      >
        <Input
          type="password" aria-label={t("Rime API 密钥", "Rime API Key")} autoComplete="new-password"
          placeholder={hasRimeKey ? t("已保存，输入以替换", "Saved, type to replace") : t("输入 Rime API 密钥", "Enter Rime API key")}
          value={drafts.rime_api_key ?? ""} onChange={(e) => setDraft("rime_api_key", e.target.value)} className={INPUT_CLASS}
        />
        <a href="https://app.rime.ai/tokens/" target="_blank" rel="noopener noreferrer" className="mt-2 inline-block text-xs text-muted-foreground underline">{t("获取 Rime API 密钥", "Rime API Tokens")}</a>
      </SettingRow>
      <SettingRow title={t("音色与试听", "Voice & preview")} value={`${draftValue("rime_speaker")} · ${draftValue("rime_speed")}×`} lazy>
        <RimeVoiceSettings model={draftValue("rime_model")} speaker={draftValue("rime_speaker")} speed={draftValue("rime_speed")}
          apiKey={draftValue("rime_api_key")} hasSavedKey={hasRimeKey} setDraft={setDraft} />
      </SettingRow>

      {/* ── Sticky save bar ── */}
      {isDirty && (
        <div className="fixed inset-x-0 bottom-0 z-50 border-t border-border/60 bg-background/95 backdrop-blur px-4 py-3">
          <div className="mx-auto flex max-w-2xl items-center justify-between">
            <span className="text-[12px] text-muted-foreground">{t("有未保存的修改", "Unsaved changes")}</span>
            <Button className={PRIMARY_BUTTON} onClick={saveAll} disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              {t("保存修改", "Save Changes")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
