import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  SessionPanelActivity,
  SessionPanelActivityItem,
} from "@deepseek-ai/dsh-client-ui-session-panel/client";
import type { QualityGateReader } from "./remote.js";

/** 侧栏轮询间隔：门禁结果在回合结束时才落盘，只读一次会永远停在打开面板那一刻。 */
export const PANEL_REFRESH_MS = 5000;
/** 会话岛的 activity source id：与小节注册 id 同一个，岛的部件才能排在小节的位置。 */
export const ACTIVITY_SOURCE_ID = "quality-gate-status";

/** 一个会话的活动快照：轮询 `state` 的 `running` 位，变化才通知订阅者。
 *  源只在被订阅期间持有定时器；面板收起后自动停，不留后台轮询。 */
interface GateActivityEntry {
  snapshot: readonly SessionPanelActivityItem[];
  readonly listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | undefined;
}

export function gateActivitySource(
  reader: QualityGateReader,
  title: () => string,
): SessionPanelActivity {
  const entries = new Map<SessionId, GateActivityEntry>();
  const refresh = async (sessionId: SessionId, entry: GateActivityEntry): Promise<void> => {
    let running = false;
    try {
      const { running: isRunning } = await reader.state(sessionId);
      running = isRunning;
    } catch {
      // gates-allow: 读失败与「没在跑」在会话岛上同形；轮询回调没有可返回的结果
    }
    const next: readonly SessionPanelActivityItem[] = running
      ? [{ id: ACTIVITY_SOURCE_ID, status: "running", text: title() }]
      : [];
    if (next.length === entry.snapshot.length) {
      return;
    }
    entry.snapshot = next;
    for (const listener of entry.listeners) {
      listener();
    }
  };
  return {
    id: ACTIVITY_SOURCE_ID,
    title,
    observe: (sessionId) => {
      let entry = entries.get(sessionId);
      if (entry === undefined) {
        entry = { snapshot: [], listeners: new Set(), timer: undefined };
        entries.set(sessionId, entry);
        void refresh(sessionId, entry);
      }
      const current = entry;
      return {
        getSnapshot: () => current.snapshot,
        subscribe: (listener) => {
          current.listeners.add(listener);
          current.timer ??= setInterval(() => {
            void refresh(sessionId, current);
          }, PANEL_REFRESH_MS);
          return () => {
            current.listeners.delete(listener);
            if (current.listeners.size === 0 && current.timer !== undefined) {
              clearInterval(current.timer);
              current.timer = undefined;
            }
          };
        },
      };
    },
  };
}
