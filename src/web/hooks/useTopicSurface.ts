import { type MutableRefObject, useCallback, useEffect, useState } from "react";
import type {
  DeskResolveTopicDecisionBody,
  DeskReverifyTopicClaimBody,
  DeskSupersedeTopicDecisionBody,
  DeskTopicTrackActionBody,
  TopicSurfaceSnapshot,
} from "../../contracts/index.js";
import { ApiError, type createDeskApi } from "../desk-api.js";

export function useTopicSurface({
  api,
  activeSurfaceTopicId,
  surfaceTopicIdRef,
  activeThreadRef,
  loadAll,
  setBusyActionId,
  setBannerError,
}: {
  api: ReturnType<typeof createDeskApi>;
  activeSurfaceTopicId: string;
  surfaceTopicIdRef: MutableRefObject<string>;
  activeThreadRef: MutableRefObject<string>;
  loadAll: (threadId?: string) => Promise<unknown>;
  setBusyActionId: (id: string | null) => void;
  setBannerError: (msg: string) => void;
}) {
  const [topicSurface, setTopicSurface] = useState<TopicSurfaceSnapshot | null>(null);

  useEffect(() => {
    if (!activeSurfaceTopicId) {
      surfaceTopicIdRef.current = "";
      setTopicSurface(null);
      return;
    }
    surfaceTopicIdRef.current = activeSurfaceTopicId;
    let cancelled = false;
    void api
      .getTopicSurface(activeSurfaceTopicId)
      .then((snap) => {
        if (!cancelled && surfaceTopicIdRef.current === activeSurfaceTopicId) {
          setTopicSurface(snap);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeSurfaceTopicId, api, surfaceTopicIdRef]);

  const resolveTopicDecision = useCallback(
    async (topicId: string, decisionId: string, body: DeskResolveTopicDecisionBody) => {
      setBusyActionId(decisionId);
      setBannerError("");
      try {
        const res = await api.resolveTopicDecision(topicId, decisionId, body);
        setTopicSurface(res.surface);
        await loadAll(activeThreadRef.current);
        return res;
      } catch (error) {
        setBannerError(
          error instanceof ApiError ? `拍板失败：${error.code}` : "拍板失败，请稍后重试。",
        );
        return null;
      } finally {
        setBusyActionId(null);
      }
    },
    [activeThreadRef, api, loadAll, setBannerError, setBusyActionId],
  );

  const supersedeTopicDecision = useCallback(
    async (topicId: string, decisionId: string, body: DeskSupersedeTopicDecisionBody) => {
      setBusyActionId(decisionId);
      setBannerError("");
      try {
        const res = await api.supersedeTopicDecision(topicId, decisionId, body);
        setTopicSurface(res.surface);
        await loadAll(activeThreadRef.current);
        return res;
      } catch (error) {
        setBannerError(
          error instanceof ApiError ? `改判失败：${error.code}` : "改判失败，请稍后重试。",
        );
        return null;
      } finally {
        setBusyActionId(null);
      }
    },
    [activeThreadRef, api, loadAll, setBannerError, setBusyActionId],
  );

  const topicTrackAction = useCallback(
    async (topicId: string, trackId: string, body: DeskTopicTrackActionBody) => {
      setBusyActionId(trackId);
      setBannerError("");
      try {
        const res = await api.topicTrackAction(topicId, trackId, body);
        setTopicSurface(res.surface);
        await loadAll(activeThreadRef.current);
        return res;
      } catch (error) {
        setBannerError(
          error instanceof ApiError ? `推进轨道失败：${error.code}` : "推进轨道失败，请稍后重试。",
        );
        return null;
      } finally {
        setBusyActionId(null);
      }
    },
    [activeThreadRef, api, loadAll, setBannerError, setBusyActionId],
  );

  const reverifyTopicClaim = useCallback(
    async (topicId: string, claimId: string, body: DeskReverifyTopicClaimBody = {}) => {
      setBusyActionId(claimId);
      setBannerError("");
      try {
        const res = await api.reverifyTopicClaim(topicId, claimId, body);
        setTopicSurface(res.surface);
        await loadAll(activeThreadRef.current);
        return res;
      } catch (error) {
        setBannerError(
          error instanceof ApiError ? `触发核实失败：${error.code}` : "触发核实失败，请稍后重试。",
        );
        return null;
      } finally {
        setBusyActionId(null);
      }
    },
    [activeThreadRef, api, loadAll, setBannerError, setBusyActionId],
  );

  return {
    topicSurface,
    setTopicSurface,
    resolveTopicDecision,
    supersedeTopicDecision,
    topicTrackAction,
    reverifyTopicClaim,
  };
}
