// YoYo桥设置页：两个配对槽位（配对 1 / 配对 2）各自独立的状态、
// 表单与清除确认；每个槽位可单独改名（自定义名优先显示，槽位号以
// 小徽标保留），槽位头展示服务端算好的连接状态徽标（已连接/已断开/
// 未配对）与该槽位的同步租约（持有中/空闲，随页面轮询更新；
// 服务端失效通知不因租约翻动触发，见 actions.ts displaySnapshot）。
// 页面顶部有一行按两槽位 connection 现算的汇总；任务计数、
// 失败记录清除与配对配置备份为全局。调 bridgeStatus /
// bridgeSetConfig / bridgeClearFailed / bridgeCreateBackup /
// bridgeListBackups / bridgeRestoreBackup / bridgeDeleteBackup 七个
// 动作。「要不要马上重拉」只有一个事实源：服务端失效通知
// （displaySnapshot 比对，本轮真的改变了显示状态才通知页面
// 重拉，空转轮次不通知）。页面自己的轮询只是兜底节奏（判定
// 在 poll-interval.ts，只看连接状态）：正常 5 秒一拉，全部
// 已配对槽位持续断开满 5 分钟放慢到 1 分钟一次（顶部显示
// 放慢提示与「立即刷新」按钮）；放慢期间连接恢复/新任务/
// 错误变化由服务端通知立即重拉，不等满 1 分钟。页面不再有
// 唤醒窗口/任务指纹那套第二决策来源。标签页切到后台时暂停
// 轮询，回到前台立即拉取。后台两个同步定时任务始终 5 秒，
// 不受页面轮询影响；
// 查询只订阅 data/error/isPending（页面实际渲染的字段），
// 拉取中状态翻动不重渲染整页。错误时间不抖靠服务端写侧去抖
// （同一条错误只记首次出现时刻，见 bridge-store.ts
// recordSlotError），断线稳态下 bridgeStatus 数据本身稳定，
// 页面不做显示归一化/缓存掩盖；时间精确到分钟只是显示格式
// （time-format.ts）。每槽位另显示健康统计（上次成功跑单、
// 24 小时成功/失败）、最近 5 条错误历史（只记状态变化）与
// 401 暂停提示；保存配对先探活（401 拒存、不可达保存带
// 警告，警告显示在槽位区）。配对
// 备份存在空间数据库里（不下载文件）：「备份当前配对」
// 一键建记录，列表里每条可恢复（确认窗后逐槽探活、结果逐槽位
// 展示）或删除（普通确认窗）。

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { formatMinuteTime } from "./time-format";
import { SLOW_POLL_MS, resolvePollIntervalMs } from "./poll-interval";

const FIELDS = actionFields<typeof Actions>();
type Status = ApiResponse<typeof api, "bridgeStatus">;
type Pairing = Status["pairings"][number];
type Job = Status["recentJobs"][number];

/** 全页时间一律精确到分钟（显示格式，见 time-format.ts）。 */
const formatTime = formatMinuteTime;

function shortJobId(jobId: string): string {
  return jobId.length > 14 ? `${jobId.slice(0, 8)}…${jobId.slice(-4)}` : jobId;
}

/** 槽位显示名：自定义名称（label）去空白后非空就用它，
 * 否则用缺省名「配对 1」/「配对 2」。全页统一走这里。 */
function displayName(pairing: Pairing): string {
  const trimmed = pairing.label.trim();
  return trimmed || `配对 ${pairing.slot}`;
}

/** 连接状态徽标：服务端按响应时刻算好（connection 字段），页面只
 * 负责配色与文案——绿已连接、红已断开、灰未配对。 */
const CONNECTION_LABEL: Record<Pairing["connection"], string> = {
  connected: "已连接",
  disconnected: "已断开",
  unpaired: "未配对",
};

const CONNECTION_DOT: Record<Pairing["connection"], string> = {
  connected: "bg-emerald-600",
  disconnected: "bg-red-600",
  unpaired: "bg-zinc-400",
};

const STATUS_LABEL: Record<string, string> = {
  queued: "待处理",
  working: "执行中",
  done: "待回送",
  failed: "失败",
  delivered: "已回送",
  cleaned: "已完成",
};

/** 一个配对槽位的完整区块：状态展示 + 配对表单 + 清除配对
 * （输入 yes 二次确认）。两个槽位各渲染一份，互不影响。
 * 保存/清除成功后靠服务端失效通知 + 本地 invalidate 立即
 * 重拉，不改变轮询节奏（节奏只由连接状态决定）。表单输入
 * 是本地受控状态、组件以槽位号为稳定 key，
 * 轮询刷新数据不会重挂载表单，输入焦点与已输入内容在轮询间
 * 保持不变。断线稳态下服务端数据本身不抖（错误时间写侧
 * 去抖），区块不需要 memo/归一化掩盖。 */
function PairingSection({ pairing }: { pairing: Pairing }) {
  const queryClient = useQueryClient();
  const slot = pairing.slot;
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [label, setLabel] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  // 保存探活的警告（已保存但连不上本地）：表单收起后仍要看得见，
  // 显示在状态区下方，下一次保存/展开修改时清掉。
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [confirmClearPairing, setConfirmClearPairing] = useState(false);
  const [clearPairingInput, setClearPairingInput] = useState("");
  // 已配对的槽位表单默认收起，点「修改」才展开；未配对直接展开。
  // editing 是本地状态，5 秒轮询刷新 pairing 数据不会把它收起，
  // 也不会冲掉已输入内容（baseUrl/token 同样是本地状态）。
  const [editing, setEditing] = useState(false);
  const showForm = !pairing.configured || editing;

  const save = useMutation({
    mutationFn: async (args: {
      baseUrl: string;
      token?: string;
      label?: string;
    }) => api.bridgeSetConfig({ ...args, slot }),
    onSuccess: (res) => {
      setBaseUrl(null);
      setToken("");
      setLabel(null);
      setFormError(null);
      setSaveNotice(
        res.probe.status === "unreachable"
          ? (res.probe.message ?? "已保存，但现在连不上本地，稍后再看")
          : null,
      );
      setEditing(false);
      queryClient.invalidateQueries({ queryKey: ["bridge-status"] });
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : String(err));
    },
  });

  const clear = useMutation({
    mutationFn: async () =>
      api.bridgeSetConfig({ baseUrl: "", clear: true, slot }),
    onSuccess: () => {
      setBaseUrl(null);
      setToken("");
      setLabel(null);
      setFormError(null);
      setEditing(false);
      setConfirmClearPairing(false);
      setClearPairingInput("");
      setSaveNotice(null);
      queryClient.invalidateQueries({ queryKey: ["bridge-status"] });
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : String(err));
    },
  });

  const urlValue = baseUrl ?? pairing.baseUrl ?? "";
  const labelValue = label ?? pairing.label;
  const nameId = `bridge-label-${slot}`;
  const urlId = `bridge-base-url-${slot}`;
  const tokenId = `bridge-token-${slot}`;
  const confirmId = `clear-pairing-confirm-${slot}`;
  const confirmTitleId = `clear-pairing-title-${slot}`;

  const onSave = () => {
    if (!urlValue.trim()) {
      // 未配对的槽位可以只改名：名称动过时走只改名保存，
      // 不要求先填隧道地址。
      if (!pairing.configured && label !== null) {
        save.mutate({ baseUrl: "", label: labelValue });
        return;
      }
      setFormError("请填写隧道地址");
      return;
    }
    save.mutate({
      baseUrl: urlValue.trim(),
      ...(token.trim() ? { token: token.trim() } : {}),
      label: labelValue,
    });
  };

  // 取消编辑：收起表单，丢弃未保存的名称、地址与令牌输入。
  const onCancel = () => {
    setBaseUrl(null);
    setToken("");
    setLabel(null);
    setFormError(null);
    setEditing(false);
  };

  return (
    <section
      aria-label={`配对 ${slot}`}
      className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4"
    >
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 break-words font-medium">
          {displayName(pairing)}
        </h2>
        {pairing.label.trim() ? (
          <span className="shrink-0 rounded border border-[var(--border)] px-1.5 py-0.5 text-xs text-[var(--dim)]">
            配对 {slot}
          </span>
        ) : null}
        <span
          aria-hidden
          className={`inline-block h-2.5 w-2.5 rounded-full ${CONNECTION_DOT[pairing.connection]}`}
        />
        <span className="text-sm font-medium">
          {CONNECTION_LABEL[pairing.connection]}
        </span>
        <span className="ml-auto text-xs text-[var(--dim)]">
          同步租约：{pairing.leaseHeld ? "持有中" : "空闲"}
        </span>
      </div>

      <dl className="mt-4 space-y-2 text-sm">
        <div className="flex gap-3">
          <dt className="w-24 shrink-0 text-[var(--dim)]">隧道地址</dt>
          <dd className="min-w-0 break-all font-mono text-[13px]">
            {pairing.baseUrl || "—"}
          </dd>
        </div>
        <div className="flex gap-3">
          <dt className="w-24 shrink-0 text-[var(--dim)]">桥令牌</dt>
          <dd className="font-mono text-[13px]">
            {pairing.tokenMasked || "—"}
          </dd>
        </div>
        <div className="flex gap-3">
          <dt className="w-24 shrink-0 text-[var(--dim)]">本地最后在线</dt>
          <dd
            className={
              pairing.connection === "disconnected"
                ? "font-medium text-red-600 dark:text-red-400"
                : undefined
            }
          >
            {formatTime(pairing.lastOnlineAt)}
          </dd>
        </div>
        {pairing.lastError ? (
          <div className="flex gap-3">
            <dt className="w-24 shrink-0 text-[var(--dim)]">最近错误</dt>
            <dd className="min-w-0 break-words text-amber-700 dark:text-amber-500">
              {pairing.lastError}
              {pairing.lastErrorAt
                ? `（${formatTime(pairing.lastErrorAt)}）`
                : ""}
            </dd>
          </div>
        ) : null}
        <div className="flex gap-3">
          <dt className="w-24 shrink-0 text-[var(--dim)]">跑单健康</dt>
          <dd className="min-w-0 break-words">
            {pairing.lastSuccessfulJobAt
              ? `上次成功跑单 ${formatTime(pairing.lastSuccessfulJobAt)}`
              : "暂无成功记录"}
            {` · 24 小时：成功 ${pairing.success24h} · 失败 ${pairing.failed24h}`}
          </dd>
        </div>
      </dl>

      {pairing.authPaused ? (
        <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          令牌被拒，暂停重试至 {formatTime(pairing.authPausedUntil)}
          ，请检查令牌
        </p>
      ) : null}

      {saveNotice ? (
        <p
          role="status"
          className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-300"
        >
          {saveNotice}
        </p>
      ) : null}

      {pairing.recentErrors.length > 0 ? (
        <div className="mt-4">
          <h3 className="text-sm text-[var(--dim)]">错误历史</h3>
          <ul className="mt-1.5 space-y-1 text-sm">
            {pairing.recentErrors.map((entry, i) => (
              <li
                key={`${entry.at}-${i}`}
                className="flex flex-wrap gap-x-2 text-[var(--dim)]"
              >
                <span className="shrink-0">{formatTime(entry.at)}</span>
                <span className="shrink-0">
                  {entry.kind === "auth"
                    ? "令牌"
                    : entry.kind === "unreachable"
                      ? "连接"
                      : "其他"}
                </span>
                <span className="min-w-0 break-words">{entry.error}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {!showForm ? (
        <div className="mt-5 border-t border-[var(--border)] pt-4">
          <button
            type="button"
            className="rounded-lg border border-[var(--border)] px-5 py-2 text-sm"
            onClick={() => {
              setFormError(null);
              setSaveNotice(null);
              setEditing(true);
            }}
          >
            修改
          </button>
        </div>
      ) : (
      <div className="mt-5 border-t border-[var(--border)] pt-4">
        <h3 className="text-sm font-medium">配对设置</h3>
        <label
          htmlFor={nameId}
          className="mt-3 block text-sm text-[var(--dim)]"
        >
          名称（留空恢复为「配对 {slot}」）
        </label>
        <input
          id={nameId}
          {...FIELDS.bridgeSetConfig.label}
          className="mt-1 w-full rounded-lg border border-[var(--border)] bg-transparent px-3 py-2 text-sm"
          placeholder={`配对 ${slot}`}
          value={labelValue}
          onChange={(e) => setLabel(e.target.value)}
        />
        <label
          htmlFor={urlId}
          className="mt-4 block text-sm text-[var(--dim)]"
        >
          隧道地址
        </label>
        <input
          id={urlId}
          {...FIELDS.bridgeSetConfig.baseUrl}
          className="mt-1 w-full rounded-lg border border-[var(--border)] bg-transparent px-3 py-2 font-mono text-sm"
          placeholder="https://yoyo-bridge.example.com"
          value={urlValue}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
        <label
          htmlFor={tokenId}
          className="mt-4 block text-sm text-[var(--dim)]"
        >
          桥令牌（留空表示不改）
        </label>
        <input
          id={tokenId}
          {...FIELDS.bridgeSetConfig.token}
          type="password"
          autoComplete="off"
          className="mt-1 w-full rounded-lg border border-[var(--border)] bg-transparent px-3 py-2 font-mono text-sm"
          placeholder={pairing.tokenMasked || "请输入桥令牌"}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        {formError ? (
          <p role="alert" className="mt-3 text-sm text-red-600">
            {formError}
          </p>
        ) : null}
        <div className="mt-4 flex gap-3">
          <button
            type="button"
            className="rounded-lg bg-[var(--accent)] px-5 py-2 text-sm font-medium text-white disabled:opacity-50"
            disabled={save.isPending}
            onClick={onSave}
          >
            {save.isPending ? "保存中…" : "保存配对"}
          </button>
          {pairing.configured ? (
            <button
              type="button"
              className="rounded-lg border border-[var(--border)] px-5 py-2 text-sm disabled:opacity-50"
              disabled={save.isPending}
              onClick={onCancel}
            >
              取消
            </button>
          ) : null}
          <button
            type="button"
            className="rounded-lg border border-[var(--border)] px-5 py-2 text-sm disabled:opacity-50"
            disabled={clear.isPending || !pairing.configured}
            onClick={() => {
              setFormError(null);
              setClearPairingInput("");
              setConfirmClearPairing(true);
            }}
          >
            清除配对
          </button>
        </div>
      </div>
      )}

      {/* 清除配对二次确认弹窗：须手动输入 yes 才能执行，只清本槽位 */}
      {confirmClearPairing ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4"
          onClick={() => {
            if (!clear.isPending) {
              setConfirmClearPairing(false);
              setClearPairingInput("");
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={confirmTitleId}
            className="w-full max-w-md rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id={confirmTitleId} className="font-medium">
              确认清除配对 {slot}？
            </h2>
            <p className="mt-2 text-sm text-[var(--dim)]">
              清除后配对 {slot}{" "}
              的隧道地址、桥令牌和名称会被一起抹掉，该槽位回到未配对状态，它的本地任务不再被领取。另一个配对不受影响。恢复配对需要回本地
              bridge-admin 重新拿令牌。
            </p>
            <label
              htmlFor={confirmId}
              className="mt-4 block text-sm text-[var(--dim)]"
            >
              请输入{" "}
              <span className="font-mono font-semibold text-[var(--text)]">
                yes
              </span>{" "}
              确认删除
            </label>
            <input
              id={confirmId}
              type="text"
              autoComplete="off"
              autoFocus
              className="mt-1 w-full rounded-lg border border-[var(--border)] bg-transparent px-3 py-2 font-mono text-sm"
              placeholder="yes"
              value={clearPairingInput}
              onChange={(e) => setClearPairingInput(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  clearPairingInput.trim().toLowerCase() === "yes" &&
                  !clear.isPending
                ) {
                  clear.mutate();
                }
              }}
            />
            {clear.error ? (
              <p role="alert" className="mt-3 text-sm text-red-600">
                清除失败：
                {clear.error instanceof Error
                  ? clear.error.message
                  : String(clear.error)}
              </p>
            ) : null}
            <div className="mt-4 flex gap-3">
              <button
                type="button"
                className="rounded-lg bg-red-600 px-5 py-2 text-sm font-medium text-white disabled:opacity-50"
                disabled={
                  clear.isPending ||
                  clearPairingInput.trim().toLowerCase() !== "yes"
                }
                onClick={() => clear.mutate()}
              >
                {clear.isPending ? "清除中…" : "确认清除配对"}
              </button>
              <button
                type="button"
                className="rounded-lg border border-[var(--border)] px-5 py-2 text-sm disabled:opacity-50"
                disabled={clear.isPending}
                onClick={() => {
                  setConfirmClearPairing(false);
                  setClearPairingInput("");
                }}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

type Backup = ApiResponse<
  typeof api,
  "bridgeListBackups"
>["backups"][number];
type RestoreResult = ApiResponse<
  typeof api,
  "bridgeRestoreBackup"
>["results"][number];

/** 备份记录里包含的槽位名：只列已配对的槽位，自定义名优先，
 * 否则「配对 N」。 */
function backupSlotNames(backup: Backup): string[] {
  return backup.pairings
    .filter((entry) => entry.configured)
    .map((entry) => entry.label.trim() || `配对 ${entry.slot}`);
}

/** 配对配置备份：备份记录存在空间数据库里（不下载文件）。
 * 「备份当前配对」一键快照（无需确认），下方是记录列表，每条可
 * 恢复（确认窗写明覆盖范围，执行后逐槽位展示结果）或删除
 * （普通确认窗）。 */
function BackupSection({
  pairings,
}: {
  pairings: Pairing[];
}) {
  const queryClient = useQueryClient();
  const backups = useQuery({
    queryKey: ["bridge-backups"],
    queryFn: () => api.bridgeListBackups({}),
    // 只订阅真正渲染的字段：拉取中（isFetching）翻动不重画区块。
    notifyOnChangeProps: ["data", "error", "isPending"],
  });
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [restoreResults, setRestoreResults] = useState<RestoreResult[] | null>(
    null,
  );
  const [confirmRestore, setConfirmRestore] = useState<Backup | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Backup | null>(null);

  const nameOf = (slot: number) => {
    const pairing = pairings.find((p) => p.slot === slot);
    return pairing ? displayName(pairing) : `配对 ${slot}`;
  };

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["bridge-backups"] });
    queryClient.invalidateQueries({ queryKey: ["bridge-status"] });
  };

  const createBackup = useMutation({
    mutationFn: async () => api.bridgeCreateBackup({}),
    onSuccess: () => {
      setActionError(null);
      setRestoreResults(null);
      setNotice("已备份");
      refresh();
    },
    onError: (err) => {
      setNotice(null);
      setActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const restoreBackup = useMutation({
    mutationFn: async (backupId: string) =>
      api.bridgeRestoreBackup({ backupId }),
    onSuccess: (res) => {
      setConfirmRestore(null);
      setActionError(null);
      setNotice(null);
      setRestoreResults(res.results);
      refresh();
    },
    onError: (err) => {
      setConfirmRestore(null);
      setRestoreResults(null);
      setActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const deleteBackup = useMutation({
    mutationFn: async (backupId: string) =>
      api.bridgeDeleteBackup({ backupId }),
    onSuccess: () => {
      setConfirmDelete(null);
      setActionError(null);
      setNotice(null);
      setRestoreResults(null);
      refresh();
    },
    onError: (err) => {
      setConfirmDelete(null);
      setActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const resultText = (result: RestoreResult): string => {
    if (result.skipped) return "备份里未配对，已跳过";
    if (!result.saved) {
      return result.probe.status === "auth"
        ? "恢复失败：桥令牌被本地拒绝，未保存，请核对令牌"
        : `未恢复：${result.probe.message ?? "已跳过"}`;
    }
    return result.probe.status === "unreachable"
      ? (result.probe.message ?? "已恢复，但现在连不上本地，稍后再看")
      : "已恢复，本地连接正常";
  };

  const list = backups.data?.backups ?? [];

  return (
    <section
      aria-label="配对配置备份"
      className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4"
    >
      <h2 className="font-medium">配对配置备份</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        把当前两个配对的配置备份到本空间数据库里（最多保留最新 10
        条），换机或令牌被覆盖时可从下方列表恢复。
      </p>
      <div className="mt-3">
        <button
          type="button"
          className="rounded-lg border border-[var(--border)] px-5 py-2 text-sm disabled:opacity-50"
          disabled={createBackup.isPending}
          onClick={() => createBackup.mutate()}
        >
          {createBackup.isPending ? "备份中…" : "备份当前配对"}
        </button>
      </div>
      {notice ? (
        <p
          role="status"
          className="mt-3 rounded-lg bg-emerald-100 px-3 py-2 text-sm text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
        >
          {notice}
        </p>
      ) : null}
      {actionError ? (
        <p role="alert" className="mt-3 text-sm text-red-600">
          {actionError}
        </p>
      ) : null}
      {restoreResults ? (
        <ul className="mt-3 space-y-1 text-sm">
          {restoreResults.map((result, index) => (
            <li
              key={`${result.slot}-${index}`}
              className={
                result.skipped
                  ? "text-[var(--dim)]"
                  : result.saved && result.probe.status === "ok"
                    ? "text-emerald-700 dark:text-emerald-400"
                    : result.saved
                      ? "text-amber-700 dark:text-amber-500"
                      : "text-red-600 dark:text-red-400"
              }
            >
              {nameOf(result.slot)}（配对 {result.slot}）：{resultText(result)}
            </li>
          ))}
        </ul>
      ) : null}

      {backups.isPending ? (
        <p className="mt-3 text-sm text-[var(--dim)]">加载备份记录…</p>
      ) : backups.error ? (
        <p role="alert" className="mt-3 text-sm text-red-600">
          备份记录加载失败：{String(backups.error)}
        </p>
      ) : list.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          还没有备份，点上方按钮备份当前配对。
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-[var(--border)]">
          {list.map((backup) => (
            <li
              key={backup.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="text-sm">{formatTime(backup.createdAt)}</div>
                <div className="mt-0.5 break-words text-xs text-[var(--dim)]">
                  {backupSlotNames(backup).join("、")}
                </div>
              </div>
              <button
                type="button"
                className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm disabled:opacity-50"
                disabled={restoreBackup.isPending || deleteBackup.isPending}
                onClick={() => {
                  setActionError(null);
                  setConfirmRestore(backup);
                }}
              >
                恢复
              </button>
              <button
                type="button"
                className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm disabled:opacity-50"
                disabled={restoreBackup.isPending || deleteBackup.isPending}
                onClick={() => {
                  setActionError(null);
                  setConfirmDelete(backup);
                }}
              >
                删除
              </button>
            </li>
          ))}
        </ul>
      )}

      {/* 恢复确认弹窗：写明覆盖范围，确认后逐槽探活恢复 */}
      {confirmRestore ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4"
          onClick={() => {
            if (!restoreBackup.isPending) setConfirmRestore(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="restore-backup-title"
            className="w-full max-w-md rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="restore-backup-title" className="font-medium">
              恢复这条备份？
            </h2>
            <p className="mt-2 text-sm text-[var(--dim)]">
              恢复将用这条备份覆盖当前配对的配置（只覆盖备份里已配对的槽位）。这条备份建于{" "}
              {formatTime(confirmRestore.createdAt)}，包含：
              {backupSlotNames(confirmRestore).join("、")}。
            </p>
            <div className="mt-4 flex gap-3">
              <button
                type="button"
                className="rounded-lg bg-[var(--accent)] px-5 py-2 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
                disabled={restoreBackup.isPending}
                onClick={() => restoreBackup.mutate(confirmRestore.id)}
              >
                {restoreBackup.isPending ? "恢复中…" : "确认恢复"}
              </button>
              <button
                type="button"
                className="rounded-lg border border-[var(--border)] px-5 py-2 text-sm disabled:opacity-50"
                disabled={restoreBackup.isPending}
                onClick={() => setConfirmRestore(null)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 删除确认弹窗：普通确认即可，不用输入 yes */}
      {confirmDelete ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4"
          onClick={() => {
            if (!deleteBackup.isPending) setConfirmDelete(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-backup-title"
            className="w-full max-w-md rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="delete-backup-title" className="font-medium">
              删除这条备份？
            </h2>
            <p className="mt-2 text-sm text-[var(--dim)]">
              这条备份建于 {formatTime(confirmDelete.createdAt)}，包含：
              {backupSlotNames(confirmDelete).join("、")}
              。删除后无法恢复，当前配对配置不受影响。
            </p>
            <div className="mt-4 flex gap-3">
              <button
                type="button"
                className="rounded-lg bg-red-600 px-5 py-2 text-sm font-medium text-white disabled:opacity-50"
                disabled={deleteBackup.isPending}
                onClick={() => deleteBackup.mutate(confirmDelete.id)}
              >
                {deleteBackup.isPending ? "删除中…" : "确认删除"}
              </button>
              <button
                type="button"
                className="rounded-lg border border-[var(--border)] px-5 py-2 text-sm disabled:opacity-50"
                disabled={deleteBackup.isPending}
                onClick={() => setConfirmDelete(null)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["bridge-status"],
    queryFn: () => api.bridgeStatus({}),
    // 只订阅页面实际渲染的字段：isFetching 是拉取过程状态、
    // 页面不渲染它，不订阅就不会因每轮拉取开始/结束整页
    // 重渲染。数据本身在断线稳态下由服务端写侧去抖保持稳定
    // （错误时间不重写），不需要显示归一化或缓存掩盖。
    notifyOnChangeProps: ["data", "error", "isPending"],
    // 兜底轮询节奏由下方定时器驱动（只看连接状态：正常 5 秒、
    // 全部已配对槽位持续断开满 5 分钟放慢到 1 分钟），不用
    // refetchInterval。真变化的即时重拉由服务端失效通知负责，
    // 不靠页面轮询猜。
  });

  const [confirmClearFailed, setConfirmClearFailed] = useState(false);
  const [clearFailedError, setClearFailedError] = useState<string | null>(null);
  const [lastCleared, setLastCleared] = useState<number | null>(null);

  const clearFailed = useMutation({
    mutationFn: async () => api.bridgeClearFailed({}),
    onSuccess: (res) => {
      setConfirmClearFailed(false);
      setClearFailedError(null);
      setLastCleared(res.deleted);
      queryClient.invalidateQueries({ queryKey: ["bridge-status"] });
    },
    onError: (err) => {
      setClearFailedError(err instanceof Error ? err.message : String(err));
    },
  });

  const data = status.data;
  const nameBySlot = new Map(
    (data?.pairings ?? []).map((pairing) => [
      pairing.slot,
      displayName(pairing),
    ]),
  );

  // 兜底轮询间隔由纯函数判定（只看连接状态：已连接/断开不足
  // 5 分钟为 5 秒，全部已配对槽位断满 5 分钟为 1 分钟）。数据
  // 尚未加载时 pairings 为空，判定为 5 秒，加载完成即按真实
  // 状态重算——打开时已断超 5 分钟直接就是 1 分钟一次。
  const pollIntervalMs = resolvePollIntervalMs({
    pairings: data?.pairings ?? [],
    now: Date.now(),
  });
  const slowed = pollIntervalMs === SLOW_POLL_MS;

  // 拉取定时器：自续链——到点拉取（成功或失败都一样）后自己
  // 安排下一次，间隔变化时整链重起。绝不依赖
  // dataUpdatedAt/errorUpdatedAt 起算：服务端失效通知曾每 5 秒
  // 强制重拉，每次拉取都把 60 秒定时器重置，页面永远等不到
  // 放慢的那一分钟，看起来就是几秒整页一闪。标签页在后台时
  // 到点不拉取（回到前台由下方监听立即拉取），与原
  // refetchIntervalInBackground: false 一致；链本身不断，
  // 回到前台后节奏照常。
  const { refetch: refetchStatus } = status;
  useEffect(() => {
    let id: ReturnType<typeof setTimeout>;
    const tick = () => {
      if (document.visibilityState === "visible") void refetchStatus();
      id = setTimeout(tick, pollIntervalMs);
    };
    id = setTimeout(tick, pollIntervalMs);
    return () => clearTimeout(id);
  }, [pollIntervalMs, refetchStatus]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refetchStatus();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refetchStatus]);

  // 放慢时的「立即刷新」：一次性马上拉取最新状态。节奏不变
  // （仍由连接状态决定），真变化本来也会由服务端失效通知
  // 立即重拉，这里只是给人一个手动入口。
  const refreshNow = () => {
    void refetchStatus();
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        <h1 className="pt-6 text-2xl font-semibold">YoYo桥</h1>
        <p className="mt-1 text-sm text-[var(--dim)]">
          本地画布经 Cloudflare 隧道把生成任务交给这里执行，结果再回送本地。最多可同时配对两个本地画布，各自独立工作。
        </p>

        {status.isPending ? (
          <p className="mt-8 text-sm text-[var(--dim)]">加载中…</p>
        ) : status.error ? (
          <div className="mt-8">
            <p className="text-sm text-red-600">
              状态加载失败：{String(status.error)}
            </p>
            <button
              type="button"
              className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm"
              onClick={() => status.refetch()}
            >
              重试
            </button>
          </div>
        ) : data ? (
          <>
            {/* 连接状态汇总：按两槽位的 connection 现算，非零项才列 */}
            <p className="mt-4 text-sm text-[var(--dim)]">
              {(() => {
                const connected = data.pairings.filter(
                  (p) => p.connection === "connected",
                ).length;
                const disconnected = data.pairings.filter(
                  (p) => p.connection === "disconnected",
                ).length;
                const unpaired = data.pairings.filter(
                  (p) => p.connection === "unpaired",
                ).length;
                if (unpaired === data.pairings.length) {
                  return `共 ${data.pairings.length} 个配对：均未配对`;
                }
                const parts: string[] = [];
                if (connected > 0) parts.push(`${connected} 已连接`);
                if (disconnected > 0) parts.push(`${disconnected} 已断开`);
                if (unpaired > 0) parts.push(`${unpaired} 未配对`);
                return `共 ${data.pairings.length} 个配对：${parts.join(" · ")}`;
              })()}
            </p>

            {/* 刷新节奏提示：放慢态明示「1 分钟刷新一次」并给
                「立即刷新」按钮。真变化由服务端通知立即重拉，
                不必等满 1 分钟。 */}
            {slowed ? (
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <p className="text-sm text-amber-700 dark:text-amber-500">
                  已断开，1 分钟刷新一次
                </p>
                <button
                  type="button"
                  className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm"
                  onClick={refreshNow}
                >
                  立即刷新
                </button>
              </div>
            ) : null}

            {/* 两个配对槽位：各自状态 + 各自表单 */}
            {data.pairings.map((pairing) => (
              <PairingSection key={pairing.slot} pairing={pairing} />
            ))}

            {/* 配对配置备份（记录存在空间数据库，列表恢复/删除） */}
            <BackupSection pairings={data.pairings} />

            {/* 计数（全局合计） */}
            <section
              aria-label="任务计数"
              className="mt-4 grid grid-cols-4 gap-3"
            >
              {(
                [
                  ["待处理", data.pending],
                  ["在途", data.inFlight],
                  ["失败", data.failed],
                  ["已完成", data.cleaned],
                ] as const
              ).map(([label, value]) => (
                <div
                  key={label}
                  className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-3 text-center"
                >
                  <div className="font-mono text-xl font-semibold">{value}</div>
                  <div className="mt-0.5 text-xs text-[var(--dim)]">{label}</div>
                </div>
              ))}
            </section>

            {/* 失败记录清除（全局） */}
            {data.clearableFailed > 0 || lastCleared != null ? (
              <section
                aria-label="失败记录"
                className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4"
              >
                {data.clearableFailed > 0 ? (
                  <>
                    <div className="flex flex-wrap items-center gap-3">
                      <p className="text-sm">
                        有{" "}
                        <span className="font-mono font-semibold">
                          {data.clearableFailed}
                        </span>{" "}
                        条失败记录
                        <span className="text-[var(--dim)]">
                          （含已完成但仍带失败原因的记录，保留 30
                          天到期自动清除）
                        </span>
                      </p>
                      {!confirmClearFailed ? (
                        <button
                          type="button"
                          className="ml-auto rounded-lg border border-red-300 px-4 py-2 text-sm text-red-700 disabled:opacity-50 dark:border-red-800 dark:text-red-400"
                          disabled={clearFailed.isPending}
                          onClick={() => {
                            setClearFailedError(null);
                            setLastCleared(null);
                            setConfirmClearFailed(true);
                          }}
                        >
                          清除失败记录
                        </button>
                      ) : null}
                    </div>
                    {confirmClearFailed ? (
                      <div className="mt-3">
                        <p className="text-sm text-[var(--dim)]">
                          确认清除这 {data.clearableFailed}{" "}
                          条失败记录？清除后无法恢复，成功和进行中的任务不受影响。
                        </p>
                        <div className="mt-3 flex gap-3">
                          <button
                            type="button"
                            className="rounded-lg bg-red-600 px-5 py-2 text-sm font-medium text-white disabled:opacity-50"
                            disabled={clearFailed.isPending}
                            onClick={() => clearFailed.mutate()}
                          >
                            {clearFailed.isPending ? "清除中…" : "确认清除"}
                          </button>
                          <button
                            type="button"
                            className="rounded-lg border border-[var(--border)] px-5 py-2 text-sm disabled:opacity-50"
                            disabled={clearFailed.isPending}
                            onClick={() => setConfirmClearFailed(false)}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : lastCleared != null ? (
                  <p className="text-sm text-[var(--dim)]">
                    已清除 {lastCleared} 条失败记录。
                  </p>
                ) : null}
                {clearFailedError ? (
                  <p role="alert" className="mt-3 text-sm text-red-600">
                    清除失败：{clearFailedError}
                  </p>
                ) : null}
              </section>
            ) : null}

            {/* 最近任务 */}
            <section aria-label="最近任务" className="mt-6">
              <h2 className="font-medium">最近任务</h2>
              {data.recentJobs.length === 0 ? (
                <p className="mt-3 text-sm text-[var(--dim)]">
                  还没有桥任务。本地画布配对后，生成的任务会出现在这里。
                </p>
              ) : (
                <ul className="mt-3 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
                  {data.recentJobs.map((job: Job) => (
                    <li key={job.jobId} className="px-4 py-3">
                      <div className="flex items-baseline gap-2 text-sm">
                        <span className="font-mono text-[13px]">
                          {shortJobId(job.jobId)}
                        </span>
                        <span className="text-[var(--dim)]">{job.kind}</span>
                        <span className="text-xs text-[var(--dim)]">
                          {nameBySlot.get(job.pairing) ?? `配对 ${job.pairing}`}
                        </span>
                        <span className="ml-auto shrink-0">
                          {STATUS_LABEL[job.status] ?? job.status}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-[var(--dim)]">
                        {job.genSize ? (
                          <span className="font-mono">{job.genSize}</span>
                        ) : null}
                        <span>更新于 {formatTime(job.updatedAt)}</span>
                      </div>
                      {job.error ? (
                        <p className="mt-1 break-words text-xs text-amber-700 dark:text-amber-500">
                          {job.error}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </main>
    </div>
  );
}
